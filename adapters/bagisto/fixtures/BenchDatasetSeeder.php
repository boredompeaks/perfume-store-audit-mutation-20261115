<?php

namespace Database\Seeders;

use Carbon\Carbon;
use Illuminate\Database\Seeder;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Schema;
/**
 * Deterministic synthetic dataset for commerce-bench (Bagisto v2.5.2).
 *
 * Logical mapping of dataset.yaml
 * ---------------------------------
 * - Categories 20: one 3-level nested-set tree (1 root, 4 children, 15 leaves).
 * - Products 10,000 logical products. Each is one Bagisto configurable parent
 *   plus 2 simple child variants (Bagisto's closest equivalent of the canonical
 *   product/variant model). Variants share the parent and a `product_number`
 *   group id and stay addressable by SKU. Hot products are groups 0..99.
 * - Customers 5,000 with 2 addresses each.
 * - Coupons 5: single-use, percentage, fixed, and two expired.
 * - Historical orders 5,000 (direct rows, synthetic, for admin/order reads).
 *
 * All rows created here are namespaced (BENCH- / bench-) and deleted on every
 * run, so the seeder is idempotent. Requires the Bagisto base install
 * (channels, locales, attribute family, inventory source) to already exist.
 */
class BenchDatasetSeeder extends Seeder
{
    private string $now;

    private string $locale;

    private int $channelId;

    private int $inventorySourceId;

    private int $familyId;

    /** @var array<string, object> */
    private array $attributes = [];

    private array $attributeTypeFields = [
        'text' => 'text_value',
        'textarea' => 'text_value',
        'price' => 'float_value',
        'boolean' => 'boolean_value',
        'select' => 'integer_value',
        'multiselect' => 'text_value',
        'datetime' => 'datetime_value',
        'date' => 'date_value',
        'file' => 'text_value',
        'image' => 'text_value',
        'checkbox' => 'text_value',
    ];

    private function envInt(string $key, int $default): int
    {
        $value = getenv($key);

        return $value === false || $value === '' ? $default : (int) $value;
    }

    private function envString(string $key, ?string $default = null): ?string
    {
        $value = getenv($key);

        return $value === false || $value === '' ? $default : $value;
    }

    public function run(): void
    {
        $this->now = Carbon::now()->format('Y-m-d H:i:s');

        $channel = DB::table('channels')->orderBy('id')->first();

        if (! $channel) {
            $this->command->error('No channel found; run the Bagisto installer first.');

            return;
        }

        $this->channelId = (int) $channel->id;
        $this->locale = (string) (DB::table('locales')->where('id', $channel->default_locale_id)->value('code') ?: config('app.locale', 'en'));
        $this->inventorySourceId = (int) (DB::table('channel_inventory_sources')->where('channel_id', $this->channelId)->value('inventory_source_id')
            ?: DB::table('inventory_sources')->value('id'));
        $this->familyId = (int) (DB::table('attribute_families')->orderBy('id')->value('id'));

        $this->attributes = DB::table('attributes')->get()->keyBy('code')->all();

        $counts = [
            'products' => $this->envInt('BENCH_PRODUCTS', 10000),
            'variants' => $this->envInt('BENCH_VARIANTS_PER_PRODUCT', 2),
            'customers' => $this->envInt('BENCH_CUSTOMERS', 5000),
            'orders' => $this->envInt('BENCH_HISTORICAL_ORDERS', 5000),
            'categories' => $this->envInt('BENCH_CATEGORIES', 20),
            'hot' => $this->envInt('BENCH_HOT_PRODUCTS', 100),
            'coldStock' => $this->envInt('BENCH_COLD_STOCK', 1000000),
            'hotStock' => $this->envInt('BENCH_HOT_STOCK', 100000),
        ];

        mt_srand($this->envInt('BENCH_RANDOM_SEED', 20261217));

        $this->command->info(sprintf(
            'bench dataset: %d product groups, %d variants/group, %d customers, %d orders',
            $counts['products'], $counts['variants'], $counts['customers'], $counts['orders']
        ));

        $this->cleanup();

        $categoryIds = $this->seedCategories($counts['categories']);
        $this->configureStore();
        $productIds = $this->seedProducts($counts, $categoryIds);
        $customerIds = $this->seedCustomers($counts['customers']);
        $this->seedCoupons();
        $this->seedHistoricalOrders($counts['orders'], $customerIds, $productIds);
        $this->seedBaseline();
        $this->seedAdmin();
        $this->emitHandles();

        Artisan::call('cache:clear');

        $this->command->info('bench dataset: done');
    }

    /* ------------------------------------------------------------------ */

    private function cleanup(): void
    {
        DB::table('orders')->where('increment_id', 'like', 'BENCH-ORD-%')->delete();
        DB::table('customers')->where('email', 'like', 'bench-customer-%@example.test')->delete();
        if (Schema::hasTable('product_images')) {
            DB::table('product_images')->whereIn('product_id', function ($query) {
                $query->select('id')->from('products')->where('sku', 'like', 'BENCH-%');
            })->delete();
        }
        DB::table('products')->where('sku', 'like', 'BENCH-%')->delete();
        DB::table('cart_rules')->where('name', 'like', 'BENCH-%')->delete();

        DB::table('product_categories')->delete();
        DB::table('category_translations')->delete();
        DB::table('categories')->delete();
    }

    private function chunkInsert(string $table, array $rows, int $size = 500): void
    {
        foreach (array_chunk($rows, $size) as $chunk) {
            DB::table($table)->insert($chunk);
        }
    }

    /* ------------------------------------------------------------------ */

    private function seedCategories(int $count): array
    {
        $count = max(20, $count);

        /* 1 root, 4 level-2, the rest level-3 */
        $tree = [1 => []];

        for ($i = 2; $i <= 5; $i++) {
            $tree[1][] = $i;
            $tree[$i] = [];
        }

        $next = 6;

        for ($i = 2; $i <= 5; $i++) {
            while ($next <= $count && count($tree[$i]) < 4) {
                $tree[$i][] = $next;
                $tree[$next] = [];
                $next++;
            }
        }

        $rows = [];
        $counter = 1;

        $walk = function (int $id, ?int $parent) use (&$walk, &$tree, &$rows, &$counter): void {
            $left = $counter++;

            foreach ($tree[$id] ?? [] as $child) {
                $walk($child, $id);
            }

            $right = $counter++;

            $rows[$id] = [
                'id' => $id,
                'position' => $id,
                'status' => 1,
                'display_mode' => 'products_and_description',
                'parent_id' => $parent,
                '_lft' => $left,
                '_rgt' => $right,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ];
        };

        $walk(1, null);

        DB::table('categories')->insert(array_values($rows));

        $translations = [];

        foreach ($rows as $id => $row) {
            $translations[] = [
                'category_id' => $id,
                'name' => 'Bench Category '.$id,
                'slug' => 'bench-cat-'.$id,
                'url_path' => 'bench-cat-'.$id,
                'description' => 'Synthetic benchmark category '.$id,
                'meta_title' => 'Bench Category '.$id,
                'meta_description' => 'Synthetic benchmark category '.$id,
                'meta_keywords' => 'bench, synthetic',
                'locale_id' => DB::table('locales')->where('code', $this->locale)->value('id'),
                'locale' => $this->locale,
            ];
        }

        $this->chunkInsert('category_translations', $translations);

        DB::table('channels')->where('id', $this->channelId)->update(['root_category_id' => 1]);

        return array_keys($rows);
    }

    private function configureStore(): void
    {
        $config = [
            'sales.payment_methods.cashondelivery.active' => '1',
            'catalog.rich_snippets.products.enable' => '1',
            'sales.order_settings.minimum_order.minimum_order_amount' => '0',
        ];

        foreach ($config as $code => $value) {
            DB::table('core_config')->updateOrInsert(
                ['code' => $code, 'channel_code' => null, 'locale_code' => null],
                ['value' => $value, 'updated_at' => $this->now, 'created_at' => $this->now]
            );
        }
    }

    /* ------------------------------------------------------------------ */

    private function attributeValue(int $productId, object $attribute, $value): array
    {
        $channelCode = $attribute->value_per_channel ? DB::table('channels')->where('id', $this->channelId)->value('code') : null;
        $locale = $attribute->value_per_locale ? $this->locale : null;

        $uniqueId = implode('|', array_filter([$channelCode, $locale, $productId, $attribute->id]));

        $row = [
            'attribute_id' => $attribute->id,
            'product_id' => $productId,
            'channel' => $channelCode,
            'locale' => $locale,
            'json_value' => null,
            'text_value' => null,
            'boolean_value' => null,
            'integer_value' => null,
            'float_value' => null,
            'datetime_value' => null,
            'date_value' => null,
        ];

        if (Schema::hasColumn('product_attribute_values', 'unique_id')) {
            $row['unique_id'] = $uniqueId;
        }

        $field = $this->attributeTypeFields[$attribute->type] ?? 'text_value';
        $row[$field] = $value;

        return $row;
    }

    /**
     * One logical product = one Bagisto configurable parent with N simple
     * child variants. This is Bagisto's closest equivalent of the canonical
     * "product with 2 variants" model used by the other platforms; the
     * variants stay individually addressable by SKU for cart/checkout.
     */
    private function seedProducts(array $counts, array $categoryIds): array
    {
        $suffixes = ['S', 'M', 'L', 'XL', 'XXL'];

        /* Parents first, so children can reference their id. */
        $parentRows = [];
        for ($i = 0; $i < $counts['products']; $i++) {
            $parentRows[] = [
                'sku' => sprintf('BENCH-P%05d', $i),
                'type' => 'configurable',
                'parent_id' => null,
                'attribute_family_id' => $this->familyId,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ];
        }
        foreach (array_chunk($parentRows, 500) as $chunk) {
            DB::table('products')->insert($chunk);
        }
        $parentIds = DB::table('products')->where('type', 'configurable')
            ->where('sku', 'like', 'BENCH-P%')->pluck('id', 'sku')->all();

        $childRows = [];
        for ($i = 0; $i < $counts['products']; $i++) {
            $parentSku = sprintf('BENCH-P%05d', $i);
            for ($v = 0; $v < $counts['variants']; $v++) {
                $childRows[] = [
                    'sku' => sprintf('BENCH-P%05d-%s', $i, $suffixes[$v % count($suffixes)]),
                    'type' => 'simple',
                    'parent_id' => $parentIds[$parentSku] ?? null,
                    'attribute_family_id' => $this->familyId,
                    'created_at' => $this->now,
                    'updated_at' => $this->now,
                ];
            }
        }
        foreach (array_chunk($childRows, 500) as $chunk) {
            DB::table('products')->insert($chunk);
        }

        $childIds = DB::table('products')->where('type', 'simple')
            ->where('sku', 'like', 'BENCH-P%')->pluck('id', 'sku')->all();

        /* One canonical product image shared by every platform. The app
           container mounts media/ read-only at /bench/media; the file is copied
           into Bagisto's public storage so the storefront can serve it. */
        $imageRelativePath = 'products/bench-product.png';
        $mediaFile = $this->envString('BENCH_MEDIA_FILE', '/bench/media/bench-product.png');
        $imageBytes = @file_get_contents($mediaFile);
        if ($imageBytes === false) {
            throw new \RuntimeException("cannot read canonical media file: {$mediaFile}");
        }
        $imageTarget = storage_path('app/public/'.$imageRelativePath);
        if (! is_dir(dirname($imageTarget))) {
            mkdir(dirname($imageTarget), 0775, true);
        }
        file_put_contents($imageTarget, $imageBytes);

        $attributeRows = [];
        $channelRows = [];
        $categoryRows = [];
        $inventoryRows = [];
        $superAttributeRows = [];

        $leafCategories = array_values(array_filter($categoryIds, fn ($id) => $id >= 6));
        /* The base install may not ship a "size" attribute; any selectable
           variant attribute is a valid super attribute for grouping. */
        $sizeAttribute = $this->attributes['size'] ?? $this->attributes['color'] ?? null;

        for ($i = 0; $i < $counts['products']; $i++) {
            $parentSku = sprintf('BENCH-P%05d', $i);
            $parentId = $parentIds[$parentSku] ?? null;
            if (! $parentId) {
                continue;
            }
            $hot = $i < $counts['hot'];

            $parentValues = [
                'name' => sprintf('Bench Product %05d', $i),
                'url_key' => strtolower(sprintf('bench-product-%05d', $i)),
                'short_description' => 'Synthetic benchmark product',
                'description' => 'Synthetic benchmark product generated for commerce-bench. No real brand.',
                'price' => 1000 + ($i % 100) * 10,
                'weight' => 1.0,
                'status' => 1,
                'visible_individually' => 1,
                'new' => $i % 2,
                'featured' => $i % 10 === 0,
                'product_number' => sprintf('BENCH-G%05d', $i),
            ];
            foreach (['image', 'small_image', 'thumbnail'] as $imageCode) {
                if (isset($this->attributes[$imageCode])) {
                    $parentValues[$imageCode] = $imageRelativePath;
                }
            }
            foreach ($parentValues as $code => $value) {
                if (isset($this->attributes[$code])) {
                    $attributeRows[] = $this->attributeValue($parentId, $this->attributes[$code], $value);
                }
            }

            $channelRows[] = ['product_id' => $parentId, 'channel_id' => $this->channelId];
            $categoryRows[] = [
                'product_id' => $parentId,
                'category_id' => $leafCategories[$i % count($leafCategories)] ?? 6,
            ];

            if ($sizeAttribute) {
                $superAttributeRows[] = ['product_id' => $parentId, 'attribute_id' => $sizeAttribute->id];
            }

            for ($v = 0; $v < $counts['variants']; $v++) {
                $variant = $suffixes[$v % count($suffixes)];
                $childSku = sprintf('BENCH-P%05d-%s', $i, $variant);
                $childId = $childIds[$childSku] ?? null;
                if (! $childId) {
                    continue;
                }

                $childValues = [
                    'name' => sprintf('Bench Product %05d %s', $i, $variant),
                    'url_key' => strtolower(sprintf('bench-product-%05d-%s', $i, $variant)),
                    'short_description' => 'Synthetic benchmark product variant',
                    'description' => 'Synthetic benchmark product variant generated for commerce-bench. No real brand.',
                    'price' => 1000 + ($i % 100) * 10 + ($variant === 'M' ? 5 : 0),
                    'weight' => 1.0,
                    'status' => 1,
                    /* The parent is the catalog entry; variants are addressed by SKU. */
                    'visible_individually' => 0,
                    'product_number' => sprintf('BENCH-G%05d', $i),
                    'size' => $variant,
                ];
                foreach ($childValues as $code => $value) {
                    if (isset($this->attributes[$code])) {
                        $attributeRows[] = $this->attributeValue($childId, $this->attributes[$code], $value);
                    }
                }

                $inventoryRows[] = [
                    'qty' => $hot ? $counts['hotStock'] : $counts['coldStock'],
                    'product_id' => $childId,
                    'vendor_id' => 0,
                    'inventory_source_id' => $this->inventorySourceId,
                ];
            }
        }

        $this->chunkInsert('product_attribute_values', $attributeRows);
        if (Schema::hasTable('product_images')) {
            $imageColumns = Schema::getColumnListing('product_images');
            $imageRows = [];
            foreach (array_values($parentIds) as $parentId) {
                $row = [];
                $values = [
                    'product_id' => $parentId,
                    'image' => $imageRelativePath,
                    'type' => 'image',
                    'position' => 0,
                    'created_at' => $this->now,
                    'updated_at' => $this->now,
                ];
                foreach ($values as $column => $value) {
                    if (in_array($column, $imageColumns, true)) {
                        $row[$column] = $value;
                    }
                }
                if (isset($row['product_id'], $row['image'])) {
                    $imageRows[] = $row;
                }
            }
            $this->chunkInsert('product_images', $imageRows);
        }
        if ($superAttributeRows && Schema::hasTable('product_super_attributes')) {
            $this->chunkInsert('product_super_attributes', $superAttributeRows);
        }
        $this->chunkInsert('product_channels', $channelRows);
        $this->chunkInsert('product_categories', $categoryRows);
        $this->chunkInsert('product_inventories', $inventoryRows);

        return array_values($childIds);
    }

    /* ------------------------------------------------------------------ */

    private function seedCustomers(int $count): array
    {
        $password = Hash::make($this->envString('BENCH_CUSTOMER_PASSWORD', 'BenchPass123!'));
        $groupId = (int) (DB::table('customer_groups')->where('code', 'guest')->value('id')
            ?: DB::table('customer_groups')->value('id'));
        $hasChannel = Schema::hasColumn('customers', 'channel_id');

        $rows = [];

        for ($i = 0; $i < $count; $i++) {
            $row = [
                'first_name' => 'Bench',
                'last_name' => sprintf('Customer%05d', $i),
                'email' => sprintf('bench-customer-%05d@example.test', $i),
                'phone' => sprintf('555%07d', $i),
                'password' => $password,
                'status' => 1,
                'is_verified' => 1,
                'is_suspended' => 0,
                'customer_group_id' => $groupId ?: null,
                'subscribed_to_news_letter' => 0,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ];

            if ($hasChannel) {
                $row['channel_id'] = $this->channelId;
            }

            $rows[] = $row;
        }

        $this->chunkInsert('customers', $rows);

        $ids = DB::table('customers')->where('email', 'like', 'bench-customer-%@example.test')->pluck('id', 'email')->all();

        $addresses = [];

        foreach ($ids as $email => $customerId) {
            for ($a = 1; $a <= 2; $a++) {
                $addresses[] = [
                    'address_type' => 'customer',
                    'customer_id' => $customerId,
                    'cart_id' => null,
                    'order_id' => null,
                    'first_name' => 'Bench',
                    'last_name' => 'Customer'.$customerId,
                    'company_name' => null,
                    'address' => sprintf('%d Synthetic Street', $a),
                    'city' => 'Beverly Hills',
                    'state' => 'CA',
                    'country' => 'US',
                    'postcode' => '90210',
                    'email' => $email,
                    'phone' => sprintf('555%07d', $customerId),
                    'vat_id' => null,
                    'default_address' => $a === 1 ? 1 : 0,
                    'use_for_shipping' => 0,
                    'additional' => null,
                    'created_at' => $this->now,
                    'updated_at' => $this->now,
                ];
            }
        }

        $this->chunkInsert('addresses', $addresses);

        return array_values($ids);
    }

    /* ------------------------------------------------------------------ */

    private function seedCoupons(): void
    {
        $rules = [
            ['name' => 'BENCH-COUPON-SINGLE', 'code' => 'BENCH-SINGLE', 'action' => 'by_percent', 'amount' => 5, 'usage' => 1, 'expired' => false],
            ['name' => 'BENCH-COUPON-PCT10', 'code' => 'BENCH-PCT10', 'action' => 'by_percent', 'amount' => 10, 'usage' => 0, 'expired' => false],
            ['name' => 'BENCH-COUPON-FIXED5', 'code' => 'BENCH-FIXED5', 'action' => 'cart_fixed', 'amount' => 5, 'usage' => 0, 'expired' => false],
            ['name' => 'BENCH-COUPON-EXPIRED1', 'code' => 'BENCH-EXPIRED-1', 'action' => 'by_percent', 'amount' => 5, 'usage' => 0, 'expired' => true],
            ['name' => 'BENCH-COUPON-EXPIRED2', 'code' => 'BENCH-EXPIRED-2', 'action' => 'cart_fixed', 'amount' => 5, 'usage' => 0, 'expired' => true],
        ];

        foreach ($rules as $rule) {
            $id = DB::table('cart_rules')->insertGetId([
                'name' => $rule['name'],
                'description' => 'Synthetic benchmark coupon',
                'starts_from' => Carbon::now()->subDay()->format('Y-m-d H:i:s'),
                'ends_till' => $rule['expired'] ? Carbon::now()->subDay()->format('Y-m-d H:i:s') : null,
                'status' => $rule['expired'] ? 0 : 1,
                'coupon_type' => 1,
                'use_auto_generation' => 0,
                'usage_per_customer' => $rule['usage'],
                'uses_per_coupon' => $rule['usage'],
                'times_used' => 0,
                'condition_type' => 1,
                'conditions' => json_encode([]),
                'end_other_rules' => 0,
                'uses_attribute_conditions' => 0,
                'action_type' => $rule['action'],
                'discount_amount' => $rule['amount'],
                'discount_quantity' => 1,
                'discount_step' => 1,
                'apply_to_shipping' => 0,
                'free_shipping' => 0,
                'sort_order' => 0,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ]);

            DB::table('cart_rule_coupons')->insert([
                'code' => $rule['code'],
                'usage_limit' => $rule['usage'],
                'usage_per_customer' => $rule['usage'],
                'times_used' => 0,
                'type' => 0,
                'is_primary' => 1,
                'expired_at' => $rule['expired'] ? Carbon::now()->subDay()->format('Y-m-d') : null,
                'cart_rule_id' => $id,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ]);

            DB::table('cart_rule_channels')->insert([
                'cart_rule_id' => $id,
                'channel_id' => $this->channelId,
            ]);
        }
    }

    /* ------------------------------------------------------------------ */

    private function seedHistoricalOrders(int $count, array $customerIds, array $productIds): void
    {
        if (! $count || ! $customerIds || ! $productIds) {
            return;
        }

        $skus = DB::table('products')->whereIn('id', $productIds)->pluck('sku', 'id')->all();
        $channelCode = DB::table('channels')->where('id', $this->channelId)->value('code') ?: 'default';
        $currency = DB::table('currencies')->where('id', DB::table('channels')->where('id', $this->channelId)->value('base_currency_id'))->value('code') ?: 'USD';

        $orderRows = [];
        $itemSource = [];

        for ($i = 1; $i <= $count; $i++) {
            $customerId = $customerIds[($i - 1) % count($customerIds)];
            $productId = $productIds[($i * 7) % count($productIds)];
            $qty = 1 + ($i % 3);
            $price = 1000 + ($i % 100) * 10;
            $total = $qty * $price;

            $orderRows[] = [
                'increment_id' => sprintf('BENCH-ORD-%06d', $i),
                'status' => $i % 5 === 0 ? 'processing' : 'completed',
                'channel_name' => $channelCode,
                'is_guest' => 0,
                'customer_email' => sprintf('bench-customer-%05d@example.test', ($i - 1) % count($customerIds)),
                'customer_first_name' => 'Bench',
                'customer_last_name' => 'Customer',
                'shipping_method' => 'flatrate_flatrate',
                'shipping_title' => 'Flat Rate - Flat Rate',
                'shipping_description' => 'Flat Rate',
                'coupon_code' => null,
                'is_gift' => 0,
                'total_item_count' => 1,
                'total_qty_ordered' => $qty,
                'base_currency_code' => $currency,
                'channel_currency_code' => $currency,
                'order_currency_code' => $currency,
                'grand_total' => $total + 10,
                'base_grand_total' => $total + 10,
                'sub_total' => $total,
                'base_sub_total' => $total,
                'tax_amount' => 0,
                'base_tax_amount' => 0,
                'shipping_amount' => 10,
                'base_shipping_amount' => 10,
                'discount_amount' => 0,
                'base_discount_amount' => 0,
                'customer_id' => $customerId,
                'customer_type' => 'Webkul\\Customer\\Models\\Customer',
                'channel_id' => $this->channelId,
                'channel_type' => 'Webkul\\Core\\Models\\Channel',
                'cart_id' => null,
                'applied_cart_rule_ids' => null,
                'created_at' => Carbon::now()->subDays($i % 365)->format('Y-m-d H:i:s'),
                'updated_at' => $this->now,
            ];

            $itemSource[] = ['source' => $i, 'productId' => $productId, 'qty' => $qty, 'price' => $price, 'total' => $total, 'sku' => $skus[$productId] ?? 'BENCH-UNKNOWN'];
        }

        $this->chunkInsert('orders', $orderRows);

        $orderIds = DB::table('orders')->where('increment_id', 'like', 'BENCH-ORD-%')->pluck('id', 'increment_id')->all();

        $itemRows = [];
        $addressRows = [];
        $paymentRows = [];

        foreach ($itemSource as $source) {
            $increment = sprintf('BENCH-ORD-%06d', $source['source']);
            $orderId = $orderIds[$increment] ?? null;

            if (! $orderId) {
                continue;
            }

            $itemRows[] = [
                'sku' => $source['sku'],
                'type' => 'simple',
                'name' => 'Bench historical item',
                'qty_ordered' => $source['qty'],
                'qty_shipped' => 0,
                'qty_invoiced' => $source['qty'],
                'qty_canceled' => 0,
                'qty_refunded' => 0,
                'price' => $source['price'],
                'base_price' => $source['price'],
                'total' => $source['total'],
                'base_total' => $source['total'],
                'product_id' => $source['productId'],
                'product_type' => 'simple',
                'order_id' => $orderId,
                'parent_id' => null,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ];

            $addressRows[] = [
                'address_type' => 'order',
                'customer_id' => null,
                'cart_id' => null,
                'order_id' => $orderId,
                'first_name' => 'Bench',
                'last_name' => 'Customer',
                'company_name' => null,
                'address' => '100 Synthetic Street',
                'city' => 'Beverly Hills',
                'state' => 'CA',
                'country' => 'US',
                'postcode' => '90210',
                'email' => 'bench-order@example.test',
                'phone' => '5550000000',
                'vat_id' => null,
                'default_address' => 0,
                'use_for_shipping' => 0,
                'additional' => null,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ];

            $paymentRows[] = [
                'order_id' => $orderId,
                'method' => 'cashondelivery',
                'method_title' => 'Cash On Delivery',
                'additional' => null,
                'created_at' => $this->now,
                'updated_at' => $this->now,
            ];
        }

        $this->chunkInsert('order_items', $itemRows);
        $this->chunkInsert('addresses', $addressRows);
        $this->chunkInsert('order_payment', $paymentRows);
    }

    /* ------------------------------------------------------------------ */

    private function seedBaseline(): void
    {
        DB::statement('CREATE TABLE IF NOT EXISTS bench_baseline_stock (
            product_id INT UNSIGNED NOT NULL PRIMARY KEY,
            qty INT NOT NULL,
            captured_at DATETIME NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');

        if (! Schema::hasColumn('bench_baseline_stock', 'captured_at')) {
            DB::statement('ALTER TABLE bench_baseline_stock ADD captured_at DATETIME NOT NULL');
        }

        DB::table('bench_baseline_stock')->truncate();

        DB::statement('INSERT INTO bench_baseline_stock (product_id, qty, captured_at)
            SELECT product_id, SUM(qty), ? FROM product_inventories GROUP BY product_id', [$this->now]);
    }

    /**
     * Emit the canonical handle manifest. seed.sh captures the marker and
     * writes adapters/bagisto/fixtures/handles.json with mode 0600.
     */
    private function emitHandles(): void
    {
        $product = DB::table('products')->where('sku', 'BENCH-P00000-S')->first();
        $order = DB::table('orders')->where('increment_id', 'like', 'BENCH-ORD-%')->orderBy('id')->first();
        $address = DB::table('addresses')->whereNotNull('customer_id')->orderBy('id')->first();
        $coupon = DB::table('cart_rule_coupons')->where('code', 'BENCH-SINGLE')->first();
        $percent = DB::table('cart_rule_coupons')->where('code', 'BENCH-PCT10')->first();

        $entry = function ($value, array $extra = []) {
            if ($value === null || $value === '') {
                return null;
            }

            return array_merge(['handle' => (string) $value], $extra);
        };

        $manifest = [
            'version' => 1,
            'platform' => 'bagisto',
            'handles' => [
                // Canonical bench-product-00001 is Bagisto group 0, variant S.
                'product' => $entry($product->sku ?? null, ['id' => $product->id ?? null, 'sku' => $product->sku ?? null]),
                'hotProduct' => $entry($product->sku ?? null, ['id' => $product->id ?? null, 'sku' => $product->sku ?? null]),
                'order' => $entry($order->increment_id ?? null, ['id' => $order->id ?? null]),
                'address' => $entry($address->id ?? null),
                'shippingMethod' => $entry('flatrate_flatrate'),
                'coupon' => $entry($coupon->code ?? null),
                'couponPercent' => $entry($percent->code ?? null),
            ],
        ];

        $this->command->line('BENCH_HANDLES='.json_encode($manifest, JSON_UNESCAPED_SLASHES));
    }

    private function seedAdmin(): void
    {
        $email = $this->envString('BENCH_ADMIN_EMAIL');
        $password = $this->envString('BENCH_ADMIN_PASSWORD');
        $admin = DB::table('admins')->orderBy('id')->first();

        if (! $admin) {
            return;
        }

        $update = ['updated_at' => $this->now];

        if ($email) {
            $update['email'] = $email;
        }

        if ($password) {
            $update['password'] = Hash::make($password);
        }

        DB::table('admins')->where('id', $admin->id)->update($update);
    }
}
