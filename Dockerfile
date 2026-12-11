# Use this version for local builds; let the publishing workflow select newer stable releases.
ARG MATOMO_VERSION=6.0.0

# Share one pinned base image between both stages so updates only need one edit.
# The suffix pins Alpine Linux 3.25, which supplies nginx and the other system packages.
ARG PHP_IMAGE=php:8.4.28-fpm-alpine3.25

# Check the download in a separate build stage so verification tools stay out of the final image.
FROM ${PHP_IMAGE} AS matomo-source
# Pass the selected version into this stage so it downloads the requested release.
ARG MATOMO_VERSION

# Stop on errors or missing values, and show commands to make failed builds easier to diagnose.
RUN set -eux; \
    # Reject unexpected version formats so download addresses use only stable release numbers.
    echo "$MATOMO_VERSION" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$'; \
    # Install only the tools needed to download Matomo's signing key and check its signature.
    apk add --no-cache gnupg; \
    # Download the chosen release; retry temporary failures and stop if the download fails.
    curl -fsSL --retry 3 "https://builds.matomo.org/matomo-${MATOMO_VERSION}.tar.gz" -o /tmp/matomo.tar.gz; \
    # Download the matching signature so the release can be checked before using it.
    curl -fsSL --retry 3 "https://builds.matomo.org/matomo-${MATOMO_VERSION}.tar.gz.asc" -o /tmp/matomo.tar.gz.asc; \
    # Keep trusted keys separate so only Matomo's signing key can verify this download.
    export GNUPGHOME="$(mktemp -d)"; \
    # Fetch Matomo's signing key over an encrypted connection.
    gpg --batch --keyserver hkps://keyserver.ubuntu.com \
        # Identify Matomo's key by its full fingerprint to avoid accepting a different signing key.
        --recv-keys F529A27008477483777FC23D63BB30D0E5D2C749; \
    # Refuse to use the download unless its signature matches Matomo's key.
    gpg --batch --verify /tmp/matomo.tar.gz.asc /tmp/matomo.tar.gz; \
    # Keep the verified release separate so only Matomo's files enter the final image.
    mkdir /release; \
    # Remove the extra matomo folder so the files will sit directly in the website folder.
    tar -xzf /tmp/matomo.tar.gz --strip-components=1 -C /release; \
    # Stop background key-download helpers when they are no longer needed.
    gpgconf --kill all

# Use the official PHP-FPM image instead of maintaining our own PHP installation.
FROM ${PHP_IMAGE}
# Record the same Matomo version that was selected for the download.
ARG MATOMO_VERSION

# Give the image a readable name when it is listed in a registry.
LABEL org.opencontainers.image.title="Matomo nginx" \
      # Explain how this image is used without implying it is the official Matomo image.
      org.opencontainers.image.description="Image-managed Matomo with directory-mounted configuration and plugins" \
      # Help users find the source and connect the GitHub package to this repository.
      org.opencontainers.image.source="https://github.com/tuuliplus/matomo-image-nginx" \
      # Show the included Matomo version even if the registry tag later points to a different build.
      org.opencontainers.image.version="${MATOMO_VERSION}"

# Let users check the included Matomo version from the container's environment.
ENV MATOMO_VERSION="${MATOMO_VERSION}" \
    # Let Matomo find both its included plugins and extra plugins mounted from the host.
    MATOMO_PLUGIN_DIRS="/var/www/html/plugins;/plugins:/opt/matomo/plugins;/custom-plugins"

# Stop on errors so missing dependencies cannot produce a seemingly successful build.
RUN set -eux; \
    # The PHP-FPM image has no web server, so add Alpine's nginx package to serve requests.
    # Provide MySQL-compatible clients from MariaDB for ExtraTools database commands.
    apk add --no-cache nginx mariadb-client; \
    # Group compilers and headers so they can be removed together once PHP features are built.
    apk add --no-cache --virtual .build-deps $PHPIZE_DEPS \
        # Supply the files needed to build PHP's image and ZIP support.
        freetype-dev libjpeg-turbo-dev libpng-dev libzip-dev; \
    # Let Matomo generate images and reports that use fonts and JPEG images.
    docker-php-ext-configure gd --with-freetype --with-jpeg; \
    # Add PHP features needed by Matomo and plugins; use available CPUs to shorten the build.
    # The base image already includes mbstring, so it is not rebuilt here.
    docker-php-ext-install -j "$(nproc)" bcmath gd mysqli pdo_mysql zip; \
    # Find the system libraries the new PHP features load, so they stay after build cleanup.
    runDeps="$( \
        scanelf --needed --nobanner --format '%n#p' --recursive /usr/local/lib/php/extensions \
            | tr ',' '\n' \
            | sort -u \
            # Skip libraries supplied by PHP itself; Alpine can resolve the rest to packages.
            | awk 'system("[ -e /usr/local/lib/" $1 " ]") == 0 { next } { print "so:" $1 }' \
    )"; \
    # Install those libraries as runtime packages before removing the build-only packages.
    apk add --no-cache --virtual .matomo-phpexts-rundeps $runDeps; \
    # Remove compilers and headers to keep the finished image small.
    apk del --no-network .build-deps; \
    # Use PHP's production defaults so we only need to maintain our own small changes.
    cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"; \
    # Send nginx logs to the container log, as the official nginx image does, instead of files that grow unseen.
    ln -sf /dev/stdout /var/log/nginx/access.log; \
    ln -sf /dev/stderr /var/log/nginx/error.log; \
    # Remove the package's placeholder site so only Matomo's site answers on port 80.
    rm /etc/nginx/http.d/default.conf; \
    # Fail the build if a required PHP feature is missing after compilation and cleanup.
    php -r 'foreach (["bcmath", "gd", "mbstring", "mysqli", "pdo_mysql", "zip", "json", "posix"] as $extension) { if (!extension_loaded($extension)) { throw new RuntimeException("Missing extension: " . $extension); } }'

# Keep Matomo's code in the image so replacing the image also replaces the application.
COPY --from=matomo-source /release/ /var/www/html/
# Save installation settings outside the application code so they survive image upgrades.
COPY image/bootstrap.php /var/www/html/bootstrap.php
# Keep our storage settings read-only and separate from the user's saved configuration.
COPY image/config.php /usr/local/share/matomo/config.php
# Run Matomo's archive command from cron; the console itself switches to the web-server user.
COPY --chmod=755 image/matomo-archive /usr/local/bin/matomo-archive
# Prepare the configurable cron service without changing the web-server entrypoint.
COPY --chmod=755 image/matomo-cron /usr/local/bin/matomo-cron
# Keep the cron entry template available to the cron service at startup.
COPY image/matomo-archive.cron /usr/local/share/matomo/matomo-archive.cron
# Preserve Matomo's expected placeholder in persistent state after misc/user becomes a symlink.
COPY --from=matomo-source /release/misc/user/index.html /usr/local/share/matomo/misc-user-index.html
# Include the license so people receiving the image can see the terms for its custom files.
COPY LICENSE /usr/local/share/matomo/LICENSE.image
# Include default settings independently of the editable host example.
COPY image/common.config.ini.php /etc/matomo/common.config.ini.php
# Apply Matomo-specific PHP settings without replacing PHP's production defaults.
COPY image/matomo.ini /usr/local/etc/php/conf.d/matomo.ini
# Apply the access rules before anyone can reach the web installer.
COPY image/matomo.nginx.conf /etc/nginx/http.d/matomo.conf
# Keep PHP-FPM private to this container and pass the container environment to Matomo.
COPY image/php-fpm-matomo.conf /usr/local/etc/php-fpm.d/zz-matomo.conf
# Run nginx and PHP-FPM together as the container's main command.
COPY --chmod=755 image/matomo-web /usr/local/bin/matomo-web
# Make the startup script executable even if the source checkout did not preserve permissions.
COPY --chmod=755 image/matomo-entrypoint /usr/local/bin/matomo-entrypoint

# Stop the build if file permissions or storage locations cannot be set up safely.
RUN set -eux; \
    # Prevent the web server from changing application code; updates must come from a new image.
    chown -R root:root /var/www/html; \
    # Prevent other users in the container from changing application code too.
    chmod -R go-w /var/www/html; \
    # Let Matomo write caches and temporary files without making the rest of the application writable.
    chown -R www-data:www-data /var/www/html/tmp; \
    # Let plugins add tracking features by regenerating these two JavaScript tracker files.
    chown www-data:www-data /var/www/html/matomo.js /var/www/html/piwik.js; \
    # Keep saved data and custom plugins in separate locations so neither hides application code.
    mkdir -p /var/lib/matomo /opt/matomo/plugins; \
    # Provide an empty directory for optional host-mounted nginx configuration.
    mkdir -p /etc/nginx/custom-conf; \
    # Provide an empty directory for optional host-mounted PHP configuration.
    mkdir -p /usr/local/etc/php/custom-conf; \
    # Make the upstream console available by name without changing its application path.
    ln -s /var/www/html/console /usr/local/bin/console; \
    # Keep generated Tag Manager files across upgrades while using the location Matomo expects.
    ln -s /var/lib/matomo/tagmanager /var/www/html/tagmanager; \
    # Remove the empty logo placeholder so the folder can be replaced with a link to saved data.
    rm /var/www/html/misc/user/index.html; \
    # Fail if Matomo adds other files here so a future update cannot silently delete them.
    rmdir /var/www/html/misc/user; \
    # Keep uploaded logos across upgrades without changing their normal addresses.
    ln -s /var/lib/matomo/misc/user /var/www/html/misc/user; \
    # Serve static files of custom plugins at the URL prefix Matomo uses for them.
    ln -s /opt/matomo/plugins /var/www/html/custom-plugins; \
    # Catch invalid nginx and PHP-FPM settings during the build rather than when the image is deployed.
    nginx -t; \
    php-fpm -t

# Give the web server 30 seconds to start and limit each check to 5 seconds so a stuck request ends quickly.
# Check the web server without needing a finished installation, so new containers can be healthy.
HEALTHCHECK --timeout=5s --start-period=30s \
    # Request a bundled tracker file to detect web-server errors without depending on the database.
    CMD curl --fail --silent --show-error http://127.0.0.1/matomo.js -o /dev/null || exit 1

# Prepare saved-data folders and check mounted settings before starting the web server.
ENTRYPOINT ["matomo-entrypoint"]
# Run nginx and PHP-FPM so stopping the container stops both, and either one failing stops the container.
CMD ["matomo-web"]
