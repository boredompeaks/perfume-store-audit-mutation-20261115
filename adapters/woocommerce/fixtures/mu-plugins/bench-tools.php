<?php
/**
 * Plugin Name: Commerce Bench Tools
 * Description: Fake payment gateway, outbound-effect suppression and benchmark-safe defaults. Synthetic data only.
 * Version: 1.0.0
 * Author: commerce-bench
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/*
 * No real email. Returning a non-null value from pre_wp_mail short-circuits
 * wp_mail() before any transport is touched.
 */
add_filter( 'pre_wp_mail', '__return_true', 1 );

/*
 * No real carrier, payment-provider, update or webhook traffic. Local
 * service names stay reachable for health checks and tooling.
 */
add_filter(
	'pre_http_request',
	static function ( $pre, $args, $url ) {
		$host    = wp_parse_url( $url, PHP_URL_HOST );
		$allowed = array( '127.0.0.1', 'localhost', 'db', 'redis', 'web' );
		// CI seeding installs pinned plugins from WordPress.org. Keep the
		// block strict everywhere else (the default is off).
		if ( '1' === getenv( 'BENCH_ALLOW_WP_ORG' ) ) {
			$allowed = array_merge(
				$allowed,
				array( 'wordpress.org', 'www.wordpress.org', 'api.wordpress.org', 'downloads.wordpress.org', 'plugins.svn.wordpress.org' )
			);
		}
		if ( $host && in_array( $host, $allowed, true ) ) {
			return $pre;
		}
		return new WP_Error( 'bench_http_blocked', 'Outbound HTTP is disabled by commerce-bench.' );
	},
	1,
	3
);

/*
 * Fake payment gateway. It always succeeds, never contacts a provider and
 * records one deterministic transaction id per order so a duplicate capture
 * attempt is observable and idempotent.
 */
add_action(
	'plugins_loaded',
	static function () {
		if ( ! class_exists( 'WC_Payment_Gateway' ) ) {
			return;
		}

		if ( ! class_exists( 'WC_Gateway_Bench_Fake' ) ) {
			class WC_Gateway_Bench_Fake extends WC_Payment_Gateway {
				public function __construct() {
					$this->id                 = 'bench_fake';
					$this->method_title       = 'Bench fake payment';
					$this->method_description = 'Always succeeds. No external provider.';
					$this->has_fields         = false;
					$this->supports           = array( 'products' );
					$this->init_settings();
					$this->title   = 'Bench fake payment';
					$this->enabled = 'yes';
				}

				public function process_payment( $order_id ) {
					$order = wc_get_order( $order_id );
					if ( ! $order ) {
						return array( 'result' => 'failure' );
					}
					if ( $order->is_paid() ) {
						return array(
							'result'   => 'success',
							'redirect' => $this->get_return_url( $order ),
						);
					}
					// One transaction id per order; repeating the call is a no-op.
					$order->payment_complete( 'bench_' . $order->get_id() );
					return array(
						'result'   => 'success',
						'redirect' => $this->get_return_url( $order ),
					);
				}
			}
		}

		add_filter(
			'woocommerce_payment_gateways',
			static function ( $gateways ) {
				$gateways[] = 'WC_Gateway_Bench_Fake';
				return $gateways;
			}
		);
	},
	20
);

/* Keep the admin lean: no marketing suggestions during a benchmark run. */
add_filter(
	'woocommerce_admin_features',
	static function ( $features ) {
		return array_values(
			array_filter(
				$features,
				static function ( $feature ) {
					return 'marketing' !== $feature;
				}
			)
		);
	}
);

/* Deterministic, quiet environment. */
add_filter( 'woocommerce_allow_tracking', '__return_false' );
add_filter( 'pre_option_woocommerce_coming_soon', static fn() => 'no' );
