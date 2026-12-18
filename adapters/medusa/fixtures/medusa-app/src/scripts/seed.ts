/**
 * Canonical benchmark dataset for Medusa.
 *
 * Run with:  npx medusa exec ./src/scripts/seed.ts
 *
 * The logical counts come from commerce-bench/dataset.yaml (a markdown table,
 * not real YAML, so it is parsed as text). Everything is synthetic and uses
 * the non-routable domain bench.invalid. No email, payment or carrier call is
 * made: notifications stay on the local provider and checkout uses the manual
 * payment provider.
 *
 * Idempotency: the store metadata key `bench_seed_id` records the seed that is
 * loaded. Re-running with the same BENCH_SEED_ID is a no-op unless FORCE_SEED=1.
 * reset.sh restores a pg_dump snapshot; seed --force is the fallback.
 */

import { ExecArgs } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  Modules,
  ProductStatus,
} from "@medusajs/framework/utils"
import {
  batchLinkProductsToCategoryWorkflow,
  batchLinksWorkflow,
  createApiKeysWorkflow,
  createCustomerAccountWorkflow,
  createInventoryLevelsWorkflow,
  createProductsWorkflow,
  createPromotionsWorkflow,
  createRegionsWorkflow,
  createSalesChannelsWorkflow,
  createShippingOptionsWorkflow,
  createStockLocationsWorkflow,
  linkSalesChannelsToApiKeyWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
  uploadFilesWorkflow,
} from "@medusajs/medusa/core-flows"
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"

const SEED_ID = process.env.BENCH_SEED_ID || "bench-v1"
const DATASET_FILE = process.env.DATASET_FILE || "/bench/dataset.yaml"
const CUSTOMER_PASSWORD = process.env.BENCH_CUSTOMER_PASSWORD || "bench-customer-password"
const RESULT_FILE = process.env.BENCH_SEED_RESULT_FILE || "/app/.bench/seed.json"
const FORCE = process.env.FORCE_SEED === "1"

/* ------------------------------------------------------------------ */
/* Deterministic helpers                                               */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function parseDataset(text: string) {
  const counts: Record<string, number> = {}
  const labels: Record<string, string> = {
    Categories: "categories",
    Products: "products",
    "Variants per product": "variantsPerProduct",
    "Stock per cold variant": "coldStock",
    "Hot SKU stock": "hotStock",
    "Product images": "productImages",
    Customers: "customers",
    Addresses: "addresses",
    Coupons: "coupons",
    "Historical orders": "historicalOrders",
    "Shipping methods": "shippingMethods",
    "Tax classes/rates": "taxRates",
  }
  for (const line of text.split("\n")) {
    if (!line.trim().startsWith("|")) continue
    const cells = line.split("|").map((c) => c.trim())
    if (cells.length < 4) continue
    const label = cells[1]
    const key = labels[label]
    if (!key) continue
    // Cells are prose ("100,000 per variant", "2 per customer"): take the
    // leading number instead of stripping separators from the whole string.
    const match = String(cells[2]).replace(/,/g, "").match(/-?\d+/)
    const n = match ? Number(match[0]) : NaN
    if (Number.isFinite(n)) counts[key] = n
  }
  const hotProducts = text.match(/([\d,]+)\s+hot products/i)
  counts.hotProducts = hotProducts ? Number(hotProducts[1].replace(/,/g, "")) : 100
  const seedMatch = text.match(/Fixed random seed recorded[^\n]*/i)
  counts.seedText = 20261217 // stable fallback; dataset.yaml currently has no numeric seed line
  if (seedMatch) {
    const m = seedMatch[0].match(/(\d{4,})/)
    if (m) counts.seedText = Number(m[1])
  }
  return counts
}

async function inBatches<T>(items: T[], size: number, fn: (batch: T[], index: number) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await fn(items.slice(i, i + size), i / size)
  }
}

async function withConcurrency<T>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<void>) {
  let next = 0
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < items.length) {
      const index = next++
      await fn(items[index], index)
    }
  })
  await Promise.all(workers)
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

export default async function seed({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const storeModule = container.resolve(Modules.STORE)
  const regionModule = container.resolve(Modules.REGION)
  const salesChannelModule = container.resolve(Modules.SALES_CHANNEL)
  const stockLocationModule = container.resolve(Modules.STOCK_LOCATION)
  const fulfillmentModule = container.resolve(Modules.FULFILLMENT)
  const productModule = container.resolve(Modules.PRODUCT)
  const customerModule = container.resolve(Modules.CUSTOMER)
  const promotionModule = container.resolve(Modules.PROMOTION)
  const authModule = container.resolve(Modules.AUTH)
  const apiKeyModule = container.resolve(Modules.API_KEY)
  const orderModule = container.resolve(Modules.ORDER)
  const inventoryModule = container.resolve(Modules.INVENTORY)

  const collectHandles = async () => {
    const [product] = await productModule.listProducts({ handle: ["bench-product-0"] }, { take: 1 })
    const [order] = await orderModule.listOrders({}, { take: 1 })
    // The address handle must belong to the identity the harness logs in as,
    // otherwise checkout cannot resolve it through /store/customers/me.
    const customerEmail = process.env.BENCH_CUSTOMER_EMAIL || "customer0@bench.invalid"
    const [customer] = await customerModule.listCustomers({ email: customerEmail }, { take: 1, relations: ["addresses"] })
    const [shipping] = await fulfillmentModule.listShippingOptions({ name: "Bench Standard" }, { take: 1 })
    const address = customer?.addresses?.[0]
    return {
      // Canonical bench-product-00001 is the first logical product; Medusa
      // handles are 0-based, so it is bench-product-0 here.
      product: { handle: product?.id, id: product?.id, slug: "bench-product-0" },
      hotProduct: { handle: product?.id, id: product?.id, slug: "bench-product-0" },
      order: { handle: order?.id, id: order?.id, displayId: order?.display_id },
      address: { handle: address?.id, id: address?.id },
      shippingMethod: { handle: shipping?.id, id: shipping?.id, name: shipping?.name },
      coupon: { handle: "BENCH-SINGLE" },
      couponPercent: { handle: "BENCH-PCT" },
    }
  }

  const datasetText = readFileSync(DATASET_FILE, "utf8")
  const ds = parseDataset(datasetText)
  const rand = mulberry32(ds.seedText)
  logger.info(`[bench-seed] parsed dataset: ${JSON.stringify(ds)}`)

  const regionName = process.env.BENCH_REGION_NAME || "Bench Region"
  const channelName = process.env.BENCH_SALES_CHANNEL || "Bench Channel"
  const locationName = process.env.BENCH_STOCK_LOCATION || "Bench Warehouse"

  const [store] = await storeModule.listStores()
  if (store?.metadata?.bench_seed_id === SEED_ID && !FORCE) {
    logger.info(`[bench-seed] seed ${SEED_ID} already loaded; skipping (FORCE_SEED=1 to reload)`)
    const [savedRegion] = await regionModule.listRegions({ name: regionName })
    const [savedChannel] = await salesChannelModule.listSalesChannels({ name: channelName })
    const [savedLocation] = await stockLocationModule.listStockLocations({ name: locationName })
    const [savedKey] = await apiKeyModule.listApiKeys({ title: "Bench Storefront" })
    await writeResult(container, {
      skipped: true,
      seed_id: SEED_ID,
      publishable_key: savedKey?.token,
      region_id: savedRegion?.id,
      sales_channel_id: savedChannel?.id,
      stock_location_id: savedLocation?.id,
      payment_provider_id: process.env.BENCH_PAYMENT_PROVIDER || "pp_system_default",
      counts: ds,
      handles: await collectHandles(),
    })
    return
  }

  /* --- store configuration ---------------------------------------- */

  let [region] = await regionModule.listRegions({ name: regionName })
  if (!region) {
    const { result } = await createRegionsWorkflow(container).run({
      input: {
        regions: [
          {
            name: regionName,
            currency_code: "usd",
            countries: ["us"],
            payment_providers: [process.env.BENCH_PAYMENT_PROVIDER || "pp_system_default"],
          },
        ],
      },
    })
    region = result[0]
  }

  let [salesChannel] = await salesChannelModule.listSalesChannels({ name: channelName })
  if (!salesChannel) {
    const { result } = await createSalesChannelsWorkflow(container).run({
      input: { salesChannelsData: [{ name: channelName }] },
    })
    salesChannel = result[0]
  }

  let [stockLocation] = await stockLocationModule.listStockLocations({ name: locationName })
  if (!stockLocation) {
    const { result } = await createStockLocationsWorkflow(container).run({
      input: {
        locations: [
          {
            name: locationName,
            address: {
              address_1: "1 Benchmark Way",
              city: "Benchville",
              country_code: "us",
              postal_code: "00000",
            },
          },
        ],
      },
    })
    stockLocation = result[0]
  }

  // Inventory is only sellable when the sales channel and the stock location
  // are linked; without it cart line additions fail with
  // "Sales channel ... is not associated with any stock location".
  const { data: locationChannels } = await query.graph({
    entity: "stock_location",
    fields: ["id", "sales_channels.id"],
    filters: { id: stockLocation.id },
  })
  const hasSalesChannel = (locationChannels?.[0]?.sales_channels || [])
    .some((channel: any) => channel.id === salesChannel.id)
  if (!hasSalesChannel) {
    await linkSalesChannelsToStockLocationWorkflow(container).run({
      input: { id: stockLocation.id, add: [salesChannel.id] },
    })
  }

  // A stock location only serves providers linked to it. The default manual
  // provider is required before a shipping option can reference it.
  const { data: locationProviders } = await query.graph({
    entity: "stock_location",
    fields: ["id", "fulfillment_providers.id"],
    filters: { id: stockLocation.id },
  })
  const hasManualProvider = (locationProviders?.[0]?.fulfillment_providers || [])
    .some((provider: any) => provider.id === "manual_manual")
  if (!hasManualProvider) {
    await batchLinksWorkflow(container).run({
      input: {
        create: [
          {
            [Modules.STOCK_LOCATION]: { stock_location_id: stockLocation.id },
            [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" },
          },
        ],
      },
    })
  }

  let [shippingProfile] = await fulfillmentModule.listShippingProfiles({ type: "default" })
  if (!shippingProfile) {
    const profiles = await fulfillmentModule.createShippingProfiles([{ name: "Default Shipping Profile", type: "default" }])
    shippingProfile = profiles[0]
  }

  let [fulfillmentSet] = await fulfillmentModule.listFulfillmentSets({ name: "Bench Fulfillment" })
  if (!fulfillmentSet) {
    const sets = await fulfillmentModule.createFulfillmentSets([
      {
        name: "Bench Fulfillment",
        type: "shipping",
        service_zones: [
          {
            name: "Bench US",
            geo_zones: [{ type: "country", country_code: "us" }],
          },
        ],
      },
    ])
    fulfillmentSet = sets[0]
  }

  // A fulfillment set is only reachable through a stock location that is
  // linked to it; shipping-option validation walks
  // service_zone -> fulfillment_set -> locations.
  const { data: locationSets } = await query.graph({
    entity: "stock_location",
    fields: ["id", "fulfillment_sets.id"],
    filters: { id: stockLocation.id },
  })
  const hasFulfillmentSet = (locationSets?.[0]?.fulfillment_sets || [])
    .some((set: any) => set.id === fulfillmentSet.id)
  if (!hasFulfillmentSet) {
    const remoteLink = container.resolve(ContainerRegistrationKeys.LINK)
    await remoteLink.create([
      {
        [Modules.STOCK_LOCATION]: { stock_location_id: stockLocation.id },
        [Modules.FULFILLMENT]: { fulfillment_set_id: fulfillmentSet.id },
      },
    ])
  }

  const { data: serviceZones } = await query.graph({
    entity: "service_zone",
    fields: ["id"],
    filters: { fulfillment_set_id: fulfillmentSet.id },
  })
  const serviceZoneId = serviceZones?.[0]?.id
  if (!serviceZoneId) throw new Error("fulfillment set has no service zone")

  const shippingOptionIds: string[] = []
  const shippingNames = ["Bench Standard", "Bench Express", "Bench Economy"]
  const shippingPrices = [500, 1500, 200]
  for (let i = 0; i < ds.shippingMethods; i++) {
    const name = shippingNames[i % shippingNames.length]
    let [option] = await fulfillmentModule.listShippingOptions({ name })
    if (!option) {
      const { result } = await createShippingOptionsWorkflow(container).run({
        // The 2.24 workflow takes the shipping option array directly.
        input: [
          {
            name,
            price_type: "flat",
            service_zone_id: serviceZoneId,
            shipping_profile_id: shippingProfile.id,
            // Registered provider id in the fulfillment_provider table.
            provider_id: "manual_manual",
            type: { label: name, description: `${name} synthetic shipping`, code: `bench-${i}` },
            prices: [{ currency_code: "usd", amount: shippingPrices[i % shippingPrices.length] }],
          },
        ] as any,
      })
      option = result[0]
    }
    shippingOptionIds.push(option.id)
  }

  /* --- categories -------------------------------------------------- */

  const existingCategories = await productModule.listProductCategories({}, { take: 1 })
  if (existingCategories.length === 0) {
    const top = await productModule.createProductCategories(
      [0, 1].map((i) => ({
        name: `Bench Category ${i}`,
        handle: `bench-category-${i}`,
        is_active: true,
        is_internal: false,
        rank: i,
      }))
    )
    const mid = await productModule.createProductCategories(
      Array.from({ length: 6 }, (_, i) => ({
        name: `Bench Subcategory ${i}`,
        handle: `bench-subcategory-${i}`,
        is_active: true,
        is_internal: false,
        rank: i,
        parent_category_id: top[i % top.length].id,
      }))
    )
    await productModule.createProductCategories(
      Array.from({ length: 12 }, (_, i) => ({
        name: `Bench Leaf ${i}`,
        handle: `bench-leaf-${i}`,
        is_active: true,
        is_internal: false,
        rank: i,
        parent_category_id: mid[i % mid.length].id,
      }))
    )
  }

  /* --- products + variants + inventory ----------------------------- */

  const existingProducts = await productModule.listProducts({}, { take: 1 })
  const variants: { id: string; sku: string; productId: string }[] = []

  if (existingProducts.length === 0) {
    /* One canonical image shared by every platform (media/bench-product.png).
       Upload it through Medusa's file module so the URL is served by the API. */
    const mediaFile = process.env.BENCH_MEDIA_FILE || "/bench/media/bench-product.png"
    if (!existsSync(mediaFile)) throw new Error(`canonical media file not found: ${mediaFile}`)
    const { result: uploadedMedia } = await uploadFilesWorkflow(container).run({
      input: {
        files: [
          {
            filename: "bench-product.png",
            mimeType: "image/png",
            content: readFileSync(mediaFile).toString("base64"),
            access: "public",
          },
        ],
      },
    })
    const productMediaUrl = uploadedMedia?.[0]?.url
    if (!productMediaUrl) throw new Error("file module did not return a product image URL")

    const productIds: string[] = []
    await inBatches(Array.from({ length: ds.products }, (_, i) => i), 100, async (batch) => {
      const { result } = await createProductsWorkflow(container).run({
        input: {
          products: batch.map((i) => ({
            title: `Bench Product ${i}`,
            handle: `bench-product-${i}`,
            status: ProductStatus.PUBLISHED,
            description: `Synthetic benchmark product ${i}`,
            shipping_profile_id: shippingProfile.id,
            thumbnail: productMediaUrl,
            images: [{ url: productMediaUrl }],
            sales_channels: [{ id: salesChannel.id }],
            options: [{ title: "Size", values: ["S", "M"] }],
            metadata: { bench_id: `product-${i}`, bench_hot: i < ds.hotProducts },
            variants: ["S", "M"].map((size, v) => ({
              title: `Size ${size}`,
              sku: `BENCH-${i}-${size}`,
              manage_inventory: true,
              allow_backorder: false,
              options: { Size: size },
              prices: [{ currency_code: "usd", amount: 1000 + (i % 500) + v }],
              metadata: { bench_id: `variant-${i}-${v}`, bench_hot: i < ds.hotProducts },
            })),
          })),
        },
      })
      for (const product of result) {
        productIds.push(product.id)
        for (const variant of product.variants || []) {
          variants.push({ id: variant.id, sku: variant.sku, productId: product.id })
        }
      }
      logger.info(`[bench-seed] products ${productIds.length}/${ds.products}`)
    })

  } else {
    const { data } = await query.graph({
      entity: "variant",
      fields: ["id", "sku", "product_id"],
      filters: { product: { handle: Array.from({ length: ds.products }, (_, i) => `bench-product-${i}`) } },
      pagination: { take: ds.products * ds.variantsPerProduct },
    })
    for (const v of data) variants.push({ id: v.id, sku: v.sku, productId: v.product_id })
  }

  // Resolve the auto-created inventory items and stock the location. This runs
  // for both a fresh and an existing catalog so a partially seeded database is
  // repaired instead of silently keeping zero stock.
  const inventoryRows: { variant_id: string; sku: string; inventory_item_id: string }[] = []
  await inBatches(variants.map((v) => v.id), 500, async (ids) => {
    const { data } = await query.graph({
      entity: "variant",
      fields: ["id", "sku", "inventory_items.inventory_item_id"],
      filters: { id: ids },
    })
    for (const v of data) {
      for (const ii of v.inventory_items || []) {
        inventoryRows.push({ variant_id: v.id, sku: v.sku, inventory_item_id: ii.inventory_item_id })
      }
    }
  })

  const existingLevels = await inventoryModule.listInventoryLevels(
    { location_id: stockLocation.id },
    { select: ["id", "inventory_item_id", "stocked_quantity"] }
  )
  const levelByItem = new Map(existingLevels.map((level: any) => [level.inventory_item_id, level]))
  const expectedStock = (sku: string) => {
    const productIndex = Number((sku || "").split("-")[1])
    const hot = Number.isFinite(productIndex) && productIndex < ds.hotProducts
    return hot ? ds.hotStock : ds.coldStock
  }
  const levels: any[] = []
  const updates: any[] = []
  for (const row of inventoryRows) {
    const expected = expectedStock(row.sku)
    const existing: any = levelByItem.get(row.inventory_item_id)
    if (!existing) {
      levels.push({ inventory_item_id: row.inventory_item_id, location_id: stockLocation.id, stocked_quantity: expected })
    } else if (Number(existing.stocked_quantity) !== expected) {
      updates.push({
        id: existing.id,
        inventory_item_id: existing.inventory_item_id,
        location_id: stockLocation.id,
        stocked_quantity: expected,
      })
    }
  }

  await inBatches(levels, 500, async (batch) => {
    await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: batch } })
  })
  await inBatches(updates, 500, async (batch) => {
    await inventoryModule.updateInventoryLevels(batch)
  })
  logger.info(`[bench-seed] inventory levels ${levels.length} new, ${updates.length} restocked, ${levelByItem.size} existing`)

  /* --- customers (login-capable) ----------------------------------- */

  const existingCustomers = await customerModule.listCustomers({}, { take: 1 })
  if (existingCustomers.length === 0) {
    await withConcurrency(Array.from({ length: ds.customers }, (_, i) => i), 10, async (i) => {
      const email = `customer${i}@bench.invalid`
      const auth = await authModule.register("emailpass", {
        url: process.env.BENCH_PUBLIC_URL || "http://medusa-api:9000",
        headers: {},
        query: {},
        protocol: "http",
        body: { email, password: CUSTOMER_PASSWORD },
      } as any)
      const authIdentityId = auth?.authIdentity?.id
      if (!authIdentityId) throw new Error(`auth register failed for ${email}: ${JSON.stringify(auth)}`)
      await createCustomerAccountWorkflow(container).run({
        input: {
          authIdentityId,
          customerData: {
            email,
            first_name: `Bench`,
            last_name: `Customer ${i}`,
            has_account: true,
            metadata: { bench_id: `customer-${i}` },
            addresses: [0, 1].map((a) => ({
              address_name: `Bench ${i}-${a}`,
              is_default_shipping: a === 0,
              is_default_billing: a === 0,
              first_name: "Bench",
              last_name: `Customer ${i}`,
              address_1: `${i} Benchmark St`,
              address_2: `Apt ${a}`,
              city: "Benchville",
              country_code: "us",
              province: "us-ny",
              postal_code: "00000",
              phone: "0000000000",
            })),
          },
        },
      })
      if (i % 500 === 0) logger.info(`[bench-seed] customers ${i}/${ds.customers}`)
    })
  }

  /* --- promotions -------------------------------------------------- */

  const promotionCodes = ["BENCH-SINGLE", "BENCH-PCT", "BENCH-FIXED", "BENCH-EXPIRED-1", "BENCH-EXPIRED-2"]
  const existingPromotions = await promotionModule.listPromotions({ code: promotionCodes })
  if (existingPromotions.length === 0) {
    const defs: any[] = [
      { code: "BENCH-SINGLE", limit: 1, value: 10, status: "active", meta: { bench_kind: "single_use" } },
      { code: "BENCH-PCT", limit: null, value: 15, status: "active", meta: { bench_kind: "percentage" } },
      { code: "BENCH-FIXED", limit: null, value: 500, status: "active", type: "fixed", meta: { bench_kind: "fixed" } },
      { code: "BENCH-EXPIRED-1", limit: null, value: 5, status: "inactive", meta: { bench_kind: "expired" } },
      { code: "BENCH-EXPIRED-2", limit: null, value: 5, status: "inactive", meta: { bench_kind: "expired" } },
    ]
    await createPromotionsWorkflow(container).run({
      input: {
        promotionsData: defs.map((d) => ({
          code: d.code,
          type: "standard",
          status: d.status,
          is_automatic: false,
          limit: d.limit,
          metadata: d.meta,
          application_method: {
            type: d.type === "fixed" ? "fixed" : "percentage",
            target_type: "order",
            allocation: "across",
            value: d.value,
            currency_code: "usd",
          },
        })) as any,
      },
    })
  }

  /* --- historical orders (read fixtures) --------------------------- */

  const existingOrders = await orderModule.listOrders({}, { take: 1 })
  if (existingOrders.length === 0) {
    const customerList = await customerModule.listCustomers({}, { take: ds.customers, select: ["id", "email"] })
    const { data: variantRows } = await query.graph({
      entity: "variant",
      fields: ["id", "title", "product_id"],
      pagination: { take: ds.variantsPerProduct * ds.products },
    })

    await inBatches(Array.from({ length: ds.historicalOrders }, (_, i) => i), 100, async (batch) => {
      await orderModule.createOrders(
        batch.map((i) => {
          const customer = customerList[i % customerList.length]
          const variant = variantRows[i % variantRows.length]
          const amount = 1000 + (i % 500)
          return {
            region_id: region.id,
            customer_id: customer.id,
            sales_channel_id: salesChannel.id,
            email: customer.email,
            currency_code: "usd",
            status: "completed",
            metadata: { bench_historical: true, bench_order_index: i },
            items: [
              {
                title: variant.title || `Bench item ${i}`,
                variant_id: variant.id,
                product_id: variant.product_id,
                quantity: 1,
                unit_price: amount,
                is_tax_inclusive: false,
                requires_shipping: true,
                subtotal: amount,
                total: amount,
                tax_total: 0,
                original_total: amount,
                original_subtotal: amount,
                original_tax_total: 0,
                discount_total: 0,
                raw_unit_price: { value: `${amount}`, currency_code: "usd" },
                raw_total: { value: `${amount}`, currency_code: "usd" },
                raw_subtotal: { value: `${amount}`, currency_code: "usd" },
                raw_tax_total: { value: "0", currency_code: "usd" },
                raw_original_total: { value: `${amount}`, currency_code: "usd" },
                raw_original_subtotal: { value: `${amount}`, currency_code: "usd" },
                raw_original_tax_total: { value: "0", currency_code: "usd" },
                raw_discount_total: { value: "0", currency_code: "usd" },
              },
            ],
            summary: {
              total: amount,
              subtotal: amount,
              tax_total: 0,
              original_total: amount,
              original_subtotal: amount,
              original_tax_total: 0,
              discount_total: 0,
            },
          } as any
        })
      )
      logger.info(`[bench-seed] historical orders ${Math.min(batch[batch.length - 1] + 1, ds.historicalOrders)}`)
    })
  }

  /* --- product <-> category links ---------------------------------- */

  // dataset.yaml has 20 categories and 10,000 products, but the product
  // creation workflow does not assign categories. Fill product_category_product
  // deterministically and evenly: product index modulo category count, with
  // both sides ordered by (tree level, numeric handle suffix) / numeric
  // suffix. 10,000 / 20 = 500 products per category. Idempotent: existing
  // links are read first, so a re-run only adds what is missing.
  {
    const levelOf = (handle: string) =>
      handle.startsWith("bench-category-") ? 0 : handle.startsWith("bench-subcategory-") ? 1 : 2
    const suffixOf = (handle: string) => Number((handle.match(/(\d+)$/) || [])[1] || 0)
    const categories = (await productModule.listProductCategories({}, { take: 100 }))
      .slice()
      .sort((a: any, b: any) => levelOf(a.handle) - levelOf(b.handle) || suffixOf(a.handle) - suffixOf(b.handle))
    const products = (await productModule.listProducts({}, {
      select: ["id", "handle"],
      relations: ["categories"],
      take: ds.products,
    } as any))
      .slice()
      .sort((a: any, b: any) => suffixOf(a.handle) - suffixOf(b.handle))
    const count = categories.length || 1
    const already = new Map<string, Set<string>>()
    for (const product of products) {
      for (const category of (product as any).categories || []) {
        if (!already.has(category.id)) already.set(category.id, new Set())
        already.get(category.id)!.add(product.id)
      }
    }
    let linked = 0
    for (let index = 0; index < categories.length; index += 1) {
      const category: any = categories[index]
      const known = already.get(category.id) || new Set<string>()
      const add = products
        .filter((_: any, productIndex: number) => productIndex % count === index)
        .map((product: any) => product.id)
        .filter((id: string) => !known.has(id))
      if (!add.length) continue
      await inBatches(add, 100, async (batch) => {
        await batchLinkProductsToCategoryWorkflow(container).run({
          input: { id: category.id, add: batch },
        })
      })
      linked += add.length
      logger.info(`[bench-seed] category ${category.handle}: linked ${add.length}`)
    }
    logger.info(`[bench-seed] product-category links: ${linked} new`)
  }

  /* --- publishable key --------------------------------------------- */

  let [apiKey] = await apiKeyModule.listApiKeys({ title: "Bench Storefront" })
  if (!apiKey) {
    const { result } = await createApiKeysWorkflow(container).run({
      input: { api_keys: [{ title: "Bench Storefront", type: "publishable", created_by: "" }] },
    })
    apiKey = result[0]
    await linkSalesChannelsToApiKeyWorkflow(container).run({
      input: { id: apiKey.id, add: [salesChannel.id] },
    })
  }

  await storeModule.updateStores(store.id, { metadata: { ...(store.metadata || {}), bench_seed_id: SEED_ID } })

  const result = {
    seed_id: SEED_ID,
    publishable_key: apiKey.token,
    region_id: region.id,
    sales_channel_id: salesChannel.id,
    stock_location_id: stockLocation.id,
    shipping_option_ids: shippingOptionIds,
    payment_provider_id: process.env.BENCH_PAYMENT_PROVIDER || "pp_system_default",
    counts: ds,
    handles: await collectHandles(),
  }
  await writeResult(container, result)
  logger.info(`[bench-seed] done: ${JSON.stringify({ ...result, publishable_key: "redacted" })}`)
}

async function writeResult(container: any, result: any) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const dir = RESULT_FILE.includes("/") ? RESULT_FILE.slice(0, RESULT_FILE.lastIndexOf("/")) : "."
  mkdirSync(dir, { recursive: true })
  writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2))
  // Human-readable summary stays redacted; the machine marker is a plain
  // stdout line (not a JSON log message) so seed.sh can parse it verbatim.
  const redacted = { ...result, ...(result.publishable_key ? { publishable_key: "redacted" } : {}) }
  logger.info(`[bench-seed] result ${JSON.stringify(redacted)}`)
  process.stdout.write(`BENCH_SEED_RESULT=${JSON.stringify(result)}\n`)
}
