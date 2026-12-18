<?php
/**
 * Print stack versions and canonical seed row counts as key=value lines.
 *
 * Run inside the WP-CLI container after seeding:
 *   wp eval-file /bench/fixtures/counts.php
 *
 * Used by the CI snapshot manifest. Read-only: it never prints credentials.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit( 1 );
}

global $wpdb;

$prefix = $wpdb->prefix;
$table_exists = static function ( $name ) use ( $wpdb ) {
	return $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $name ) ) === $name;
};
$count = static function ( $sql ) use ( $wpdb ) {
	$value = $wpdb->get_var( $sql ); // phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared
	return null === $value ? 0 : (int) $value;
};

$versions = array(
	'wordpress_version'  => get_bloginfo( 'version' ),
	'woocommerce_version' => class_exists( 'WooCommerce' ) ? WC()->version : 'n/a',
	'mysql_version'      => $wpdb->db_version(),
	'php_version'        => PHP_VERSION,
	'table_prefix'       => $prefix,
);

$counts = array(
	'products'            => $count( "SELECT COUNT(*) FROM {$prefix}posts WHERE post_type = 'product' AND post_status NOT IN ('trash','auto-draft')" ),
	'product_variations'  => $count( "SELECT COUNT(*) FROM {$prefix}posts WHERE post_type = 'product_variation' AND post_status NOT IN ('trash','auto-draft')" ),
	'product_categories'  => $count( "SELECT COUNT(*) FROM {$prefix}term_taxonomy WHERE taxonomy = 'product_cat'" ),
	'attachments'         => $count( "SELECT COUNT(*) FROM {$prefix}posts WHERE post_type = 'attachment'" ),
	'coupons'             => $count( "SELECT COUNT(*) FROM {$prefix}posts WHERE post_type = 'shop_coupon' AND post_status NOT IN ('trash','auto-draft')" ),
	'users_total'         => $count( "SELECT COUNT(*) FROM {$prefix}users" ),
	'customers'           => $count( "SELECT COUNT(DISTINCT user_id) FROM {$prefix}usermeta WHERE meta_key = '{$prefix}capabilities' AND meta_value LIKE '%customer%'" ),
	'administrators'      => $count( "SELECT COUNT(DISTINCT user_id) FROM {$prefix}usermeta WHERE meta_key = '{$prefix}capabilities' AND meta_value LIKE '%administrator%'" ),
	'orders_hpos'         => $table_exists( "{$prefix}wc_orders" ) ? $count( "SELECT COUNT(*) FROM {$prefix}wc_orders" ) : 0,
	'orders_legacy'       => $count( "SELECT COUNT(*) FROM {$prefix}posts WHERE post_type = 'shop_order' AND post_status NOT IN ('trash','auto-draft')" ),
	'order_items'         => $table_exists( "{$prefix}woocommerce_order_items" ) ? $count( "SELECT COUNT(*) FROM {$prefix}woocommerce_order_items" ) : 0,
	'order_itemmeta'      => $table_exists( "{$prefix}woocommerce_order_itemmeta" ) ? $count( "SELECT COUNT(*) FROM {$prefix}woocommerce_order_itemmeta" ) : 0,
	'api_keys'            => $table_exists( "{$prefix}woocommerce_api_keys" ) ? $count( "SELECT COUNT(*) FROM {$prefix}woocommerce_api_keys" ) : 0,
);

foreach ( array_merge( $versions, $counts ) as $key => $value ) {
	echo $key . '=' . $value . "\n";
}
