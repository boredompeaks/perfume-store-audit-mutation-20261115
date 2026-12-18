<?php
/**
 * Upsert a WooCommerce REST API key for the benchmark admin user.
 *
 * The key and secret come from the environment; they are never printed.
 * Modern WooCommerce stores the consumer key hashed and the consumer secret
 * as the plaintext "cs_..." value (char(43)), exactly as WC_Auth::create_keys()
 * does. The old code stored both hashed, which no longer fits the schema.
 *
 * Run with: wp eval-file /bench/fixtures/create-api-key.php
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit( 1 );
}

$key    = getenv( 'WOO_CONSUMER_KEY' );
$secret = getenv( 'WOO_CONSUMER_SECRET' );

if ( ! $key || ! $secret ) {
	fwrite( STDERR, "WOO_CONSUMER_KEY/WOO_CONSUMER_SECRET not set; skipping API key creation.\n" );
	return;
}

$admin_login = getenv( 'WOO_ADMIN_USER' ) ?: 'benchadmin';
$user        = get_user_by( 'login', $admin_login );
if ( ! $user ) {
	fwrite( STDERR, "Admin user {$admin_login} not found; skipping API key creation.\n" );
	exit( 1 );
}

global $wpdb;
$table = $wpdb->prefix . 'woocommerce_api_keys';

$hashed_key = wc_api_hash( $key );
$wpdb->delete( $table, array( 'consumer_key' => $hashed_key ) );
$inserted = $wpdb->insert(
	$table,
	array(
		'user_id'         => $user->ID,
		'description'     => 'commerce-bench',
		'permissions'     => 'read_write',
		'consumer_key'    => $hashed_key,
		'consumer_secret' => $secret,
		'truncated_key'   => substr( $key, -7 ),
	)
);

if ( false === $inserted ) {
	fwrite( STDERR, "Failed to insert API key: {$wpdb->last_error}\n" );
	exit( 1 );
}

fwrite( STDOUT, "API key upserted for {$user->user_login} (read_write).\n" );
