# WordPress + WooCommerce web image for commerce-bench.
#
# The official WordPress image supplies Apache + mod_php on PHP 8.3.
# We only add the Redis PHP extension (object cache), OPcache, curl
# (healthcheck), and the benchmark PHP/Apache defaults.

ARG WORDPRESS_VERSION=7.2
FROM wordpress:${WORDPRESS_VERSION}-php8.3-apache

ARG REDIS_PECL_VERSION=6.2.0

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl; \
    savedAptMark="$(apt-mark showmanual)"; \
    apt-get install -y --no-install-recommends $PHPIZE_DEPS; \
    pecl install "redis-${REDIS_PECL_VERSION}"; \
    docker-php-ext-enable redis; \
    docker-php-ext-install -j"$(nproc)" opcache; \
    a2enmod rewrite headers expires; \
    apt-mark auto '.*' > /dev/null; \
    [ -z "$savedAptMark" ] || apt-mark manual $savedAptMark; \
    apt-get purge -y --auto-remove -o APT::AutoRemove::RecommendsImportant=false; \
    rm -rf /var/lib/apt/lists/* /tmp/pear

COPY fixtures/php/bench.ini /usr/local/etc/php/conf.d/zz-bench.ini
COPY fixtures/apache/oob.conf /etc/apache2/conf-enabled/zz-bench-oob.conf
