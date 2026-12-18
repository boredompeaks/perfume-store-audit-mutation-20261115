<?php
/**
 * Deterministic WooCommerce dataset seed for commerce-bench.
 *
 * Run inside the WP-CLI container:
 *   wp eval-file /bench/fixtures/seed.php
 *
 * Counts are overridable with BENCH_* environment variables so the same
 * script can generate a smoke dataset during adapter development. The
 * canonical run uses dataset.yaml counts (the defaults below).
 *
 * This script is idempotent: it exits early when the dataset marker for
 * this WooCommerce version is already present. To reseed, restore the
 * seed snapshot or start from a fresh volume.
 *
 * Synthetic data only: example.invalid emails, fake people, no payment or
 * carrier provider calls.
 */

if ( ! defined( 'ABSPATH' ) ) {
	fwrite( STDERR, "seed.php must run through wp eval-file\n" );
	exit( 1 );
}

function bench_log( $message ) {
	if ( class_exists( 'WP_CLI' ) ) {
		WP_CLI::log( $message );
	} else {
		fwrite( STDOUT, $message . "\n" );
	}
}

function bench_env_int( $name, $default ) {
	$value = getenv( $name );
	return false === $value || '' === $value ? (int) $default : (int) $value;
}

function bench_env( $name, $default = '' ) {
	$value = getenv( $name );
	return false === $value || '' === $value ? $default : $value;
}

$seed        = bench_env_int( 'BENCH_SEED', 20260101 );
$counts      = array(
	'categories' => bench_env_int( 'BENCH_CATEGORIES', 20 ),
	'products'   => bench_env_int( 'BENCH_PRODUCTS', 10000 ),
	'variants'   => 2,
	'hot'        => bench_env_int( 'BENCH_HOT_PRODUCTS', 100 ),
	'customers'  => bench_env_int( 'BENCH_CUSTOMERS', 5000 ),
	'orders'     => bench_env_int( 'BENCH_HISTORICAL_ORDERS', 5000 ),
);
$marker      = 'bench_dataset_v1_wc_' . WC()->version;
$customer_pw = bench_env( 'BENCH_CUSTOMER_PASSWORD' );
$email_domain = bench_env( 'BENCH_CUSTOMER_EMAIL_DOMAIN', 'example.invalid' );
$admin_email = bench_env( 'WOO_ADMIN_EMAIL', 'benchadmin@example.invalid' );

if ( get_option( 'bench_dataset_marker' ) === $marker ) {
	bench_log( "Dataset marker {$marker} already present; nothing to do." );
	return;
}

if ( '' === $customer_pw ) {
	fwrite( STDERR, "BENCH_CUSTOMER_PASSWORD is required\n" );
	exit( 1 );
}

mt_srand( $seed );
wp_defer_term_counting( true );
wp_defer_comment_counting( true );

bench_log( "Seeding WooCommerce {$marker} with seed {$seed}" );

/* ------------------------------------------------------------------ */
/* Attributes and terms                                                */
/* ------------------------------------------------------------------ */

/**
 * Ensure a global product attribute plus its terms exist and are
 * registered in this request (wc_create_attribute only registers on the
 * next request otherwise).
 */
function bench_ensure_attribute( $slug, $label, array $terms ) {
	$taxonomy = 'pa_' . $slug;
	$attribute_id = wc_attribute_taxonomy_id_by_name( $slug );
	if ( ! $attribute_id ) {
		$attribute_id = wc_create_attribute(
			array(
				'name'         => $label,
				'slug'         => $slug,
				'type'         => 'select',
				'order_by'     => 'menu_order',
				'has_archives' => false,
			)
		);
		if ( is_wp_error( $attribute_id ) ) {
			$attribute_id = 0;
		}
		delete_transient( 'wc_attribute_taxonomies' );
	}
	if ( ! taxonomy_exists( $taxonomy ) ) {
		register_taxonomy(
			$taxonomy,
			array( 'product', 'product_variation' ),
			array(
				'hierarchical' => false,
				'show_ui'      => false,
				'query_var'    => false,
				'rewrite'      => false,
				'public'       => false,
			)
		);
	}
	$term_ids  = array();
	$term_slugs = array();
	foreach ( $terms as $term ) {
		$existing = get_term_by( 'name', $term, $taxonomy );
		if ( ! $existing ) {
			$created  = wp_insert_term( $term, $taxonomy );
			$existing = is_wp_error( $created ) ? null : get_term( (int) $created['term_id'], $taxonomy );
		}
		$term_ids[ $term ]   = $existing ? (int) $existing->term_id : 0;
		$term_slugs[ $term ] = $existing ? $existing->slug : sanitize_title( $term );
	}
	return array(
		'name'       => $taxonomy,
		'label'      => $label,
		'term_ids'   => $term_ids,
		'term_slugs' => $term_slugs,
	);
}

$size_attr  = bench_ensure_attribute( 'size', 'Size', array( 'S', 'M' ) );
$color_attr = bench_ensure_attribute( 'color', 'Color', array( 'Black', 'White' ) );

/* ------------------------------------------------------------------ */
/* Categories: 20 terms in a 3-level tree                               */
/* ------------------------------------------------------------------ */

$category_ids = array();
$root_a = wp_insert_term( 'Bench Apparel', 'product_cat' );
$root_b = wp_insert_term( 'Bench Accessories', 'product_cat' );
$category_ids[] = is_wp_error( $root_a ) ? 0 : (int) $root_a['term_id'];
$category_ids[] = is_wp_error( $root_b ) ? 0 : (int) $root_b['term_id'];
$roots = array( $category_ids[0], $category_ids[1] );
for ( $i = 0; $i < 6; $i++ ) {
	$parent = $roots[ $i % 2 ];
	$term   = wp_insert_term( sprintf( 'Bench Group %02d', $i + 1 ), 'product_cat', array( 'parent' => $parent ) );
	$category_ids[] = is_wp_error( $term ) ? 0 : (int) $term['term_id'];
}
$group_ids = array_slice( $category_ids, 2, 6 );
for ( $i = 0; $i < 12; $i++ ) {
	$parent = $group_ids[ $i % 6 ];
	$term   = wp_insert_term( sprintf( 'Bench Collection %02d', $i + 1 ), 'product_cat', array( 'parent' => $parent ) );
	$category_ids[] = is_wp_error( $term ) ? 0 : (int) $term['term_id'];
}
$category_ids = array_values( array_filter( $category_ids ) );
bench_log( 'Categories: ' . count( $category_ids ) );

/* ------------------------------------------------------------------ */
/* Shared product image                                                */
/* ------------------------------------------------------------------ */

// One canonical image shared with every platform (media/bench-product.png).
// The cli container mounts the canonical media directory read-only.
$media_file = getenv( 'BENCH_MEDIA_FILE' ) ?: '/bench/media/bench-product.png';
$png        = @file_get_contents( $media_file );
if ( false === $png ) {
	fwrite( STDERR, "Cannot read canonical media file: {$media_file}\n" );
	exit( 1 );
}
$canonical_hash = hash( 'sha256', $png );

$image_id     = (int) get_option( 'bench_image_id', 0 );
$current_file = $image_id ? get_attached_file( $image_id ) : '';
$image_stale  = ! $image_id || ! get_post( $image_id ) || ! $current_file || ! file_exists( $current_file )
	|| ! hash_equals( $canonical_hash, hash_file( 'sha256', $current_file ) );
if ( $image_stale ) {
	$upload = wp_upload_bits( 'bench-product.png', null, $png );
	if ( ! empty( $upload['error'] ) ) {
		fwrite( STDERR, 'Image upload failed: ' . $upload['error'] . "\n" );
		exit( 1 );
	}
	$image_id = wp_insert_attachment(
		array(
			'post_title'     => 'Bench product image',
			'post_mime_type' => 'image/png',
			'post_status'    => 'inherit',
		),
		$upload['file']
	);
	require_once ABSPATH . 'wp-admin/includes/image.php';
	wp_update_attachment_metadata( $image_id, wp_generate_attachment_metadata( $image_id, $upload['file'] ) );
	update_option( 'bench_image_id', $image_id );
}

/* ------------------------------------------------------------------ */
/* Products and variations                                             */
/* ------------------------------------------------------------------ */

$sizes  = array( 'S', 'M' );
$colors = array( 'Black', 'White' );
$hot_product_ids = array();
$hot_variation_ids = array();
$all_variation_ids = array();
$product_count = $counts['products'];

for ( $i = 1; $i <= $product_count; $i++ ) {
	$is_hot = $i <= $counts['hot'];
	$sku    = sprintf( 'BENCH-%06d', $i );

	$product = new WC_Product_Variable();
	$product->set_name( sprintf( 'Bench Product %05d', $i ) );
	$product->set_sku( $sku );
	$product->set_status( 'publish' );
	$product->set_catalog_visibility( 'visible' );
	$product->set_short_description( sprintf( 'Synthetic benchmark product %05d.', $i ) );
	$product->set_category_ids( array( $category_ids[ $i % count( $category_ids ) ] ) );
	$product->set_image_id( $image_id );

	$size = new WC_Product_Attribute();
	$size->set_name( $size_attr['name'] );
	$size->set_options( array_values( $size_attr['term_ids'] ) );
	$size->set_visible( true );
	$size->set_variation( true );

	$color = new WC_Product_Attribute();
	$color->set_name( $color_attr['name'] );
	$color->set_options( array_values( $color_attr['term_ids'] ) );
	$color->set_visible( true );
	$color->set_variation( true );

	$product->set_attributes( array( $size, $color ) );
	$product->update_meta_data( '_bench_hot', $is_hot ? 'yes' : 'no' );
	$product_id = $product->save();

	if ( $is_hot ) {
		$hot_product_ids[] = $product_id;
	}

	for ( $v = 0; $v < $counts['variants']; $v++ ) {
		$variation = new WC_Product_Variation();
		$variation->set_parent_id( $product_id );
		$variation->set_attributes(
			array(
				$size_attr['name']  => $size_attr['term_slugs'][ $sizes[ $v % count( $sizes ) ] ],
				$color_attr['name'] => $color_attr['term_slugs'][ $colors[ $v % count( $colors ) ] ],
			)
		);
		$variation->set_sku( $sku . '-' . ( $v + 1 ) );
		$variation->set_regular_price( (string) ( 10 + ( $i % 50 ) ) );
		$variation->set_manage_stock( true );
		$variation->set_stock_quantity( $is_hot ? 100000 : 1000000 );
		$variation->set_stock_status( 'instock' );
		$variation->set_backorders( 'no' );
		$variation->update_meta_data( '_bench_hot', $is_hot ? 'yes' : 'no' );
		$variation_id = $variation->save();
		$all_variation_ids[] = $variation_id;
		if ( $is_hot ) {
			$hot_variation_ids[] = $variation_id;
		}
	}

	WC_Product_Variable::sync( $product_id );

	if ( 0 === $i % 500 ) {
		bench_log( "Products: {$i}/{$product_count}" );
	}
}

bench_log( 'Products and variations: ' . $product_count . ' / ' . count( $all_variation_ids ) );

/* ------------------------------------------------------------------ */
/* Customers and two addresses each                                    */
/* ------------------------------------------------------------------ */

$customer_ids = array();
$sample_addresses = array();
for ( $i = 1; $i <= $counts['customers']; $i++ ) {
	$login = sprintf( 'benchcust%05d', $i );
	$email = $login . '@' . $email_domain;
	$user  = get_user_by( 'login', $login );
	if ( $user ) {
		$customer_ids[] = (int) $user->ID;
	} else {
		$user_id = wp_insert_user(
			array(
				'user_login' => $login,
				'user_pass'  => $customer_pw,
				'user_email' => $email,
				'first_name' => 'Bench',
				'last_name'  => sprintf( 'Customer%05d', $i ),
				'role'       => 'customer',
			)
		);
		if ( is_wp_error( $user_id ) ) {
			continue;
		}
		$customer_ids[] = (int) $user_id;
	}
	$user_id = (int) $customer_ids[ count( $customer_ids ) - 1 ];
	$state   = array( 'CA', 'NY', 'TX', 'WA' )[ $i % 4 ];
	$billing = array(
		'first_name' => 'Bench',
		'last_name'  => sprintf( 'Customer%05d', $i ),
		'company'    => '',
		'address_1'  => sprintf( '%d Market Street', 100 + ( $i % 9000 ) ),
		'address_2'  => 'Suite ' . ( $i % 50 ),
		'city'       => 'Bench City',
		'state'      => $state,
		'postcode'   => sprintf( '%05d', ( $i * 37 ) % 99999 ),
		'country'    => 'US',
		'email'      => $email,
		'phone'      => sprintf( '555-%04d', $i % 10000 ),
	);
	$shipping = $billing;
	$shipping['address_1'] = sprintf( '%d Warehouse Road', 10 + ( $i % 900 ) );
	$shipping['address_2'] = '';
	foreach ( $billing as $field => $value ) {
		update_user_meta( $user_id, 'billing_' . $field, $value );
	}
	foreach ( $shipping as $field => $value ) {
		update_user_meta( $user_id, 'shipping_' . $field, $value );
	}
	if ( $i <= 100 ) {
		$sample_addresses[ 'customer-' . $user_id ] = array(
			'billing'  => $billing,
			'shipping' => $shipping,
		);
	}
	if ( 0 === $i % 1000 ) {
		bench_log( "Customers: {$i}/{$counts['customers']}" );
	}
}

/* ------------------------------------------------------------------ */
/* Shipping, tax                                                       */
/* ------------------------------------------------------------------ */

$zone = new WC_Shipping_Zone();
$zone->set_zone_name( 'Bench Zone' );
$zone->save();
$zone->add_location( 'US', 'country' );
$shipping_prices = array( 5, 10, 15 );
$shipping_instance_ids = array();
foreach ( $shipping_prices as $index => $cost ) {
	$instance_id = $zone->add_shipping_method( 'flat_rate' );
	if ( $instance_id ) {
		$shipping_instance_ids[] = $instance_id;
		update_option(
			'woocommerce_flat_rate_' . $instance_id . '_settings',
			array(
				'title'      => 'Bench Flat ' . $cost,
				'tax_status' => 'taxable',
				'cost'       => (string) $cost,
			)
		);
	}
}

$reduced_class = '';
if ( function_exists( 'wc_create_tax_class' ) ) {
	$created = wc_create_tax_class( 'Reduced rate' );
	if ( ! is_wp_error( $created ) ) {
		$reduced_class = $created;
	}
}
global $wpdb;
$wpdb->insert(
	$wpdb->prefix . 'woocommerce_tax_rates',
	array(
		'tax_rate_country'  => 'US',
		'tax_rate_state'    => 'CA',
		'tax_rate'          => '8.2500',
		'tax_rate_name'     => 'CA Sales Tax',
		'tax_rate_priority' => 1,
		'tax_rate_compound' => 0,
		'tax_rate_shipping' => 1,
		'tax_rate_order'    => 0,
		'tax_rate_class'    => '',
	)
);
$wpdb->insert(
	$wpdb->prefix . 'woocommerce_tax_rates',
	array(
		'tax_rate_country'  => 'US',
		'tax_rate_state'    => 'CA',
		'tax_rate'          => '4.0000',
		'tax_rate_name'     => 'Reduced Rate',
		'tax_rate_priority' => 1,
		'tax_rate_compound' => 0,
		'tax_rate_shipping' => 1,
		'tax_rate_order'    => 0,
		'tax_rate_class'    => $reduced_class,
	)
);

/* ------------------------------------------------------------------ */
/* Coupons: single-use, percentage, fixed, two expired                 */
/* ------------------------------------------------------------------ */

$coupon_specs = array(
	array( 'code' => 'bench-single', 'type' => 'fixed_cart', 'amount' => '5', 'usage_limit' => 1 ),
	array( 'code' => 'bench-percent', 'type' => 'percent', 'amount' => '10', 'usage_limit' => 0 ),
	array( 'code' => 'bench-fixed', 'type' => 'fixed_cart', 'amount' => '7.50', 'usage_limit' => 0 ),
	array( 'code' => 'bench-expired-1', 'type' => 'percent', 'amount' => '15', 'usage_limit' => 0, 'expired' => true ),
	array( 'code' => 'bench-expired-2', 'type' => 'fixed_cart', 'amount' => '3', 'usage_limit' => 0, 'expired' => true ),
);
foreach ( $coupon_specs as $spec ) {
	$coupon = new WC_Coupon( $spec['code'] );
	$coupon->set_code( $spec['code'] );
	$coupon->set_discount_type( $spec['type'] );
	$coupon->set_amount( (float) $spec['amount'] );
	$coupon->set_usage_limit( (int) $spec['usage_limit'] );
	$coupon->set_individual_use( false );
	$coupon->set_free_shipping( false );
	if ( ! empty( $spec['expired'] ) ) {
		$coupon->set_date_expires( time() - ( 30 * DAY_IN_SECONDS ) );
	}
	$coupon->save();
}

/* ------------------------------------------------------------------ */
/* Historical orders                                                   */
/* ------------------------------------------------------------------ */

$order_ids = array();
for ( $i = 1; $i <= $counts['orders']; $i++ ) {
	$customer_id = $customer_ids[ $i % count( $customer_ids ) ];
	$order       = wc_create_order(
		array(
			'customer_id' => $customer_id,
			'created_via' => 'bench',
		)
	);
	if ( is_wp_error( $order ) ) {
		continue;
	}
	$order->set_customer_id( $customer_id );
	$item_count = 1 + ( $i % 3 );
	for ( $j = 0; $j < $item_count; $j++ ) {
		$variation_id = $all_variation_ids[ ( $i * 7 + $j * 13 ) % count( $all_variation_ids ) ];
		$variation    = wc_get_product( $variation_id );
		if ( $variation ) {
			$order->add_product( $variation, 1 + ( $j % 2 ) );
		}
	}
	$billing  = array();
	$shipping = array();
	foreach ( array( 'first_name', 'last_name', 'company', 'address_1', 'address_2', 'city', 'state', 'postcode', 'country', 'email', 'phone' ) as $field ) {
		$billing[ $field ]  = get_user_meta( $customer_id, 'billing_' . $field, true );
		$shipping[ $field ] = get_user_meta( $customer_id, 'shipping_' . $field, true );
	}
	$order->set_address( $billing, 'billing' );
	$order->set_address( $shipping, 'shipping' );
	$order->set_payment_method( 'bench_fake' );
	$order->set_transaction_id( 'hist-' . $i );
	$created = time() - ( 400 * DAY_IN_SECONDS ) + ( $i * 60 );
	$order->set_date_created( gmdate( 'Y-m-d H:i:s', $created ) );
	$order->set_date_paid( gmdate( 'Y-m-d H:i:s', $created + 60 ) );
	// Historical sales must not touch current stock. WooCommerce renamed the
	// order prop setter; support both spellings across pinned versions.
	if ( method_exists( $order, 'set_order_stock_reduced' ) ) {
		$order->set_order_stock_reduced( true );
	} elseif ( method_exists( $order, 'set_stock_reduced' ) ) {
		$order->set_stock_reduced( true );
	}
	$order->calculate_totals( false );
	$order->set_status( 'completed' );
	$order->save();
	$order_ids[] = $order->get_id();
	if ( 0 === $i % 1000 ) {
		bench_log( "Orders: {$i}/{$counts['orders']}" );
	}
}

/* ------------------------------------------------------------------ */
/* Store settings                                                      */
/* ------------------------------------------------------------------ */

update_option( 'woocommerce_currency', 'USD' );
update_option( 'woocommerce_default_country', 'US:CA' );
update_option( 'woocommerce_allowed_countries', 'specific' );
update_option( 'woocommerce_specific_allowed_countries', array( 'US' ) );
update_option( 'woocommerce_ship_to_countries', '' );
update_option( 'woocommerce_calc_taxes', 'yes' );
update_option( 'woocommerce_prices_include_tax', 'no' );
update_option( 'woocommerce_enable_coupons', 'yes' );
update_option( 'woocommerce_coupons_enabled', 'yes' );
update_option( 'woocommerce_cart_redirect_after_add', 'no' );
update_option( 'woocommerce_enable_ajax_add_to_cart', 'yes' );
update_option( 'woocommerce_price_num_decimals', 2 );
update_option( 'woocommerce_coming_soon', 'no' );
update_option( 'woocommerce_allow_tracking', 'no' );
update_option( 'woocommerce_onboarding_profile', array( 'skipped' => true ) );
update_option( 'woocommerce_task_list_hidden', 'yes' );
update_option( 'default_role', 'customer' );
update_option( 'blogdescription', 'commerce-bench WooCommerce stack' );

/* ------------------------------------------------------------------ */
/* Manifest for the runner                                             */
/* ------------------------------------------------------------------ */

$manifest_dir = wp_upload_dir()['basedir'] . '/bench';
if ( ! is_dir( $manifest_dir ) ) {
	wp_mkdir_p( $manifest_dir );
}
$first_address_key = array_key_first( $sample_addresses );
$first_address     = $first_address_key !== null ? $sample_addresses[ $first_address_key ] : null;
$handles           = array(
	// Canonical bench-product-00001 is WooCommerce's first product (1-based).
	'product'        => array( 'handle' => (string) ( $hot_product_ids[0] ?? '' ), 'id' => $hot_product_ids[0] ?? null, 'sku' => 'BENCH-000001' ),
	'hotProduct'     => array( 'handle' => (string) ( $hot_product_ids[0] ?? '' ), 'id' => $hot_product_ids[0] ?? null, 'sku' => 'BENCH-000001' ),
	'order'          => array( 'handle' => (string) ( $order_ids[0] ?? '' ), 'id' => $order_ids[0] ?? null ),
	'address'        => array( 'handle' => (string) ( $first_address_key ?? '' ), 'address' => $first_address ),
	'shippingMethod' => array( 'handle' => 'flat_rate', 'instanceIds' => $shipping_instance_ids ),
	'coupon'         => array( 'handle' => 'bench-single' ),
	'couponPercent'  => array( 'handle' => 'bench-percent' ),
);
$manifest = array(
	'platform'             => 'woocommerce',
	'version'              => 1,
	'handles'              => $handles,
	'woocommerce_version'  => WC()->version,
	'wordpress_version'    => get_bloginfo( 'version' ),
	'seed'                 => $seed,
	'counts'               => $counts,
	'sku_prefix'           => 'BENCH-',
	'hot_product_ids'      => $hot_product_ids,
	'hot_variation_ids'    => $hot_variation_ids,
	'customer_ids'         => $customer_ids,
	'historical_order_ids' => $order_ids,
	'coupon_codes'         => wp_list_pluck( $coupon_specs, 'code' ),
	'sample_addresses'     => $sample_addresses,
	'generated_at'         => gmdate( 'c' ),
);
file_put_contents(
	$manifest_dir . '/manifest.json',
	wp_json_encode( $manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES )
);

// seed.sh captures this marker and writes fixtures/handles.json (mode 0600).
echo 'BENCH_HANDLES=' . wp_json_encode( array( 'version' => 1, 'platform' => 'woocommerce', 'handles' => $handles ) ) . "\n";

update_option( 'bench_dataset_marker', $marker );
update_option( 'bench_manifest_path', $manifest_dir . '/manifest.json' );

wp_defer_term_counting( false );
wp_defer_comment_counting( false );
wp_cache_flush();
wc_delete_product_transients();

bench_log( 'Done. Manifest: ' . $manifest_dir . '/manifest.json' );
