<?php
/**
 * Assert that the seeding container cannot reach a mail transport.
 *
 * Run inside the WP-CLI container before seeding:
 *   wp eval-file /bench/fixtures/mail-probe.php
 *
 * Fails when sendmail_path is not neutralized or the bench-tools mu-plugin
 * (which short-circuits wp_mail) is not loaded. Both mail() and wp_mail() are
 * exercised; with the guard in place neither opens an SMTP connection.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit( 1 );
}

$sendmail = (string) ini_get( 'sendmail_path' );
$mail_hook = has_filter( 'pre_wp_mail' );

echo 'sendmail_path=' . $sendmail . "\n";
echo 'pre_wp_mail_filter=' . ( false === $mail_hook ? 'missing' : (string) $mail_hook ) . "\n";

if ( false === strpos( $sendmail, '/bin/true' ) ) {
	fwrite( STDERR, "sendmail_path is not neutralized\n" );
	exit( 1 );
}
if ( false === $mail_hook ) {
	fwrite( STDERR, "bench-tools mu-plugin is not loaded in this container\n" );
	exit( 1 );
}

$mail = @mail( 'probe@example.invalid', 'probe', 'probe' );
echo 'mail_return=' . ( $mail ? 'true' : 'false' ) . "\n";

$wp_mail = wp_mail( 'probe@example.invalid', 'probe', 'probe' );
echo 'wp_mail_return=' . ( $wp_mail ? 'true' : 'false' ) . "\n";

echo "mail probe ok\n";
