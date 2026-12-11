#!/bin/sh
set -eu

runtime="${CONTAINER_RUNTIME:-docker}"
image="${1:-matomo-image-nginx:test}"
platform="linux/$("$runtime" image inspect "$image" --format '{{.Architecture}}')"
root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
temporary="$(mktemp -d)"
name="matomo-image-test-$(date +%s)-$$"
upgrade="$name:upgrade"
database_password="$(openssl rand -hex 16)"
root_password="$(openssl rand -hex 16)"
archive_schedule="* * * * *"

mkdir -p "$temporary/config" "$temporary/plugins" "$temporary/nginx-conf" "$temporary/php-conf"
sed \
    -e "s/^MATOMO_DB_PASSWORD=.*/MATOMO_DB_PASSWORD=$database_password/" \
    -e "s/^MARIADB_ROOT_PASSWORD=.*/MARIADB_ROOT_PASSWORD=$root_password/" \
    -e "s/^MATOMO_ARCHIVE_SCHEDULE=.*/MATOMO_ARCHIVE_SCHEDULE=$archive_schedule/" \
    "$root/example/.env.example" > "$temporary/.env"
cp "$root/tests/fixtures/common.config.ini.php" "$temporary/config/common.config.ini.php"
cp -R "$root/tests/fixtures/ImageTest" "$temporary/plugins/"
printf 'memory_limit = 512M\n' > "$temporary/php-conf/custom.ini"
# Hidden files in host plugins, such as Apache access files, must stay private.
printf 'Require all granted\n' > "$temporary/plugins/ImageTest/.htaccess"
mkdir "$temporary/plugins/ImageTest/.private"
cp "$root/tests/fixtures/ImageTest/asset.js" "$temporary/plugins/ImageTest/.private/asset.js"

compose() {
    "$runtime" compose --project-name "$name" --env-file "$temporary/.env" \
        -f "$temporary/compose.yaml" "$@"
}

write_compose() {
    MATOMO_TEST_IMAGE="$1" \
    MATOMO_TEST_CONFIG_DIR="$temporary/config" \
    MATOMO_TEST_PLUGIN_DIR="$temporary/plugins" \
    MATOMO_TEST_NGINX_CONF_DIR="$temporary/nginx-conf" \
    MATOMO_TEST_PHP_CONF_DIR="$temporary/php-conf" \
    awk '
        /^  (matomo|archiver):$/ {
            service = $1
            sub(/:$/, "", service)
            print
            next
        }
        /^x-matomo-image: &matomo-image / {
            print "x-matomo-image: &matomo-image " ENVIRON["MATOMO_TEST_IMAGE"]
            image_found++
            next
        }
        /^  database:$/ {
            service = "database"
            print
            next
        }
        service == "matomo" && /^      - "80:80"$/ {
            print "      - \"127.0.0.1::80\""
            port_found = 1
            next
        }
        (service == "matomo" || service == "archiver") && /^      - \.\/config:\/etc\/matomo:ro,z$/ {
            print "      - " ENVIRON["MATOMO_TEST_CONFIG_DIR"] ":/etc/matomo:ro,z"
            config_found++
            next
        }
        (service == "matomo" || service == "archiver") && /^      - \.\/plugins:\/opt\/matomo\/plugins:ro,z$/ {
            print "      - " ENVIRON["MATOMO_TEST_PLUGIN_DIR"] ":/opt/matomo/plugins:ro,z"
            plugins_found++
            next
        }
        service == "matomo" && /^      # - \.\/nginx-conf:\/etc\/nginx\/custom-conf:ro,Z$/ {
            print "      - " ENVIRON["MATOMO_TEST_NGINX_CONF_DIR"] ":/etc/nginx/custom-conf:ro,Z"
            nginx_found = 1
            next
        }
        service == "matomo" && /^      # - \.\/php-conf:\/usr\/local\/etc\/php\/custom-conf:ro,Z$/ {
            print "      - " ENVIRON["MATOMO_TEST_PHP_CONF_DIR"] ":/usr/local/etc/php/custom-conf:ro,Z"
            php_conf_found = 1
            next
        }
        { print }
        END {
            if (image_found != 1 || !port_found || config_found != 2 || plugins_found != 2 || !nginx_found || !php_conf_found) {
                exit 1
            }
        }
    ' "$root/example/compose.example.yaml" > "$temporary/compose.yaml" || {
        echo >&2 "Could not apply test settings to the Compose example"
        return 1
    }
}

matomo_exec() {
    compose exec -T matomo "$@"
}

matomo_exec_www_data() {
    compose exec -T --user www-data matomo "$@"
}

cleanup() {
    status=$?
    trap - EXIT
    if [ "$status" -ne 0 ]; then
        compose logs matomo >&2 || true
        compose logs archiver >&2 || true
        compose logs database >&2 || true
    fi
    compose down --volumes --remove-orphans >/dev/null 2>&1 || true
    "$runtime" image rm "$upgrade" >/dev/null 2>&1 || true
    rm -rf "$temporary"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

write_compose "$image"
compose config --quiet
printf 'MATOMO_DB_PASSWORD=%s\nMARIADB_ROOT_PASSWORD=%s\n' \
    "$database_password" "$root_password" > "$temporary/missing-schedule.env"
if "$runtime" compose --project-name "$name" --env-file "$temporary/missing-schedule.env" \
    -f "$temporary/compose.yaml" config --quiet > "$temporary/missing-schedule.log" 2>&1; then
    echo >&2 "Compose should require MATOMO_ARCHIVE_SCHEDULE"
    exit 1
fi
grep -q 'MATOMO_ARCHIVE_SCHEDULE' "$temporary/missing-schedule.log"
"$runtime" run --rm --entrypoint grep "$image" -q \
    '^enable_browser_archiving_triggering = 0$' /etc/matomo/common.config.ini.php
compose up -d database

attempt=0
until compose exec -T database healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 60 ] || { echo >&2 "Database did not become ready"; exit 1; }
    sleep 2
done
packet_size="$(compose exec -T database sh -c \
    'MYSQL_PWD="$MARIADB_PASSWORD" mariadb --host=127.0.0.1 --user="$MARIADB_USER" --batch --skip-column-names --execute="SELECT @@global.max_allowed_packet"')"
[ "$packet_size" -ge 64000000 ] || {
    echo >&2 "MariaDB max_allowed_packet is $packet_size, expected at least 64000000"
    exit 1
}

start() {
    write_compose "$1"
    compose up -d --force-recreate matomo >/dev/null
    port="$(compose port matomo 80 | head -n 1 | sed 's/.*://')"
    url="http://127.0.0.1:$port"
    attempt=0
    until curl -fsS "$url/matomo.js" -o /dev/null; do
        attempt=$((attempt + 1))
        [ "$attempt" -lt 30 ] || { echo >&2 "nginx did not become ready"; exit 1; }
        sleep 1
    done
}

http_status() {
    actual="$(curl --path-as-is -sS -D "$temporary/headers" -o "$temporary/response" -w '%{http_code}' "$url$1")"
    [ "$actual" = "$2" ] || { echo >&2 "$1 returned $actual, expected $2"; exit 1; }
}

cache_control() {
    http_status "$1" 200
    actual_cache_control="$(tr -d '\r' < "$temporary/headers" | sed -n 's/^[Cc]ache-[Cc]ontrol: //p')"
    [ "$actual_cache_control" = "$2" ] || {
        echo >&2 "$1 returned Cache-Control '$actual_cache_control', expected '$2'"
        exit 1
    }
}

probe() {
    matomo_exec_www_data php /tmp/image-config-test.php "$@"
}

access_policy() {
    http_status /tmp 403
    if ! tr -d '\r' < "$temporary/headers" | grep -qix 'Server: nginx'; then
        echo >&2 "nginx must send only its product name in the Server header"
        exit 1
    fi
    if grep -q 'nginx/[0-9]' "$temporary/response"; then
        echo >&2 "nginx error pages must not contain a server version"
        exit 1
    fi
    for path in /tmp/private.js /config/global.ini.php /core/Config.php \
        /lang/en.json /lang/de.json /vendor/autoload.php /libs/upgradephp/upgrade.php \
        /plugins/CoreHome/CoreHome.php /custom-plugins/ImageTest/private.php \
        /custom-plugins/ImageTest/plugin.json /custom-plugins/ImageTest/.htaccess \
        /custom-plugins/ImageTest/.private/asset.js; do
        http_status "$path" 403
    done
    http_status /custom-plugins/ImageTest/asset.js 200
    http_status /custom-plugins/ImageTest/ 403
    http_status /plugins/Morpheus/images/logo.svg 200
    http_status /matomo.js 200
    http_status /console 200
    http_status /bootstrap.php 403
}

start "$image"
matomo_exec php -r 'exit(ini_get("memory_limit") === "512M" ? 0 : 1);'
matomo_exec cmp /usr/local/share/matomo/misc-user-index.html \
    /var/lib/matomo/misc/user/index.html
matomo_exec test ! -e /var/www/html/config/config.ini.php
compose cp "$root/tests/fixtures/ImageTest/asset.js" matomo:/var/www/html/tmp/private.js
access_policy
if tr -d '\r' < "$temporary/headers" | grep -qi '^X-Image-Test:'; then
    echo >&2 "Custom nginx header should not be present without a mount"
    exit 1
fi
compose cp "$root/tests/config.php" matomo:/tmp/image-config-test.php
compose cp "$root/tests/install.php" matomo:/tmp/image-install-test.php
matomo_exec php -r '
    foreach (["json", "gd", "mbstring", "mysqli", "pdo_mysql", "zip", "bcmath", "Zend OPcache"] as $extension) {
        if (!extension_loaded($extension)) throw new RuntimeException("Missing PHP extension: " . $extension);
    }
'
matomo_exec sh -c 'mysql --version; mysqldump --version; mysqladmin --version'
matomo_exec nginx -t
matomo_exec php-fpm -t
# PHP-FPM must only be reachable through nginx inside the container.
matomo_exec sh -c 'netstat -ltn | grep -q "127.0.0.1:9000 " && ! netstat -ltn | grep -q ":::9000 \|0.0.0.0:9000 "'

http_status "/index.php?module=Installation&action=welcome" 200
http_status "/index.php?module=Installation&action=systemCheck" 200
if grep -q "couldn&#039;t write\|couldn't write" "$temporary/response"; then
    echo >&2 "Installer write checks failed"
    exit 1
fi
probe en first
matomo_exec_www_data php /tmp/image-install-test.php
matomo_exec_www_data php console core:update --yes
matomo_exec_www_data php console plugin:activate ImageTest
matomo_exec php console image-test:identity /var/lib/matomo/php-console-identity
matomo_exec console image-test:identity "/var/lib/matomo/path console identity"
compose run --rm --no-deps matomo console image-test:identity /var/lib/matomo/run-console-identity
matomo_exec_www_data console image-test:identity /var/lib/matomo/nonroot-console-identity
# Alpine lists www-data as a member of its own group, so PHP may report group 82 twice;
# compare each group once.
groups="$(matomo_exec id -G www-data | tr ' ' '\n' | sort -u | tr '\n' ',')"
for identity in php-console-identity "path console identity" run-console-identity nonroot-console-identity; do
    matomo_exec sh -c '
        identity="$(cat "$1")"
        test "${identity%:*}" = "82:82" \
            && test "$(printf "%s" "${identity##*:}" | tr "," "\n" | sort -u | tr "\n" ",")" = "$2" \
            && test "$(stat -c "%u:%g" "$1")" = "82:82"
    ' sh "/var/lib/matomo/$identity" "$groups"
done
matomo_exec php -r 'exit(posix_geteuid() === 0 ? 0 : 1);'
"$runtime" run --rm --user 65534:65534 --entrypoint php "$image" -r \
    '$_SERVER["SCRIPT_FILENAME"] = "/var/www/html/console"; require "/var/www/html/bootstrap.php"; exit(posix_geteuid() === 65534 ? 0 : 1);'
if matomo_exec console no-such-command > "$temporary/console-error.log" 2>&1; then
    echo >&2 "Invalid console commands should fail"
    exit 1
fi
if matomo_exec php -d disable_functions=posix_setuid console --version > "$temporary/console-error.log" 2>&1; then
    echo >&2 "Console should fail when privilege dropping is unavailable"
    exit 1
fi
grep -q 'Matomo console requires the PHP POSIX function posix_setuid' "$temporary/console-error.log"
if "$runtime" run --rm --cap-drop SETUID --entrypoint php "$image" console --version \
    > "$temporary/console-error.log" 2>&1; then
    echo >&2 "Console should fail when it cannot drop root privileges"
    exit 1
fi
grep -q 'Could not run the Matomo console as www-data' "$temporary/console-error.log"
matomo_exec_www_data php console config:set 'General.default_language="en"'
probe en first active
compose up -d archiver
compose exec -T archiver sh -c 'test "$(cat /proc/1/comm)" = crond'
compose exec -T archiver grep -Fqx \
    "$archive_schedule /usr/local/bin/matomo-archive >> /proc/1/fd/1 2>&1" \
    /etc/crontabs/root
attempt=0
while :; do
    compose logs --no-color archiver > "$temporary/archiver.log"
    if grep -q 'done: .*no error' "$temporary/archiver.log"; then
        break
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -lt 45 ] || {
        cat "$temporary/archiver.log" >&2
        echo >&2 "Scheduled archiving did not succeed or its output did not reach container logs"
        exit 1
    }
    sleep 2
done
compose exec -T --user www-data archiver env PATH=/usr/bin:/bin \
    /usr/local/bin/matomo-archive --force-idsites=1
if MATOMO_ARCHIVE_SCHEDULE="99 * * * *" \
    compose run --rm --no-deps archiver > "$temporary/invalid-schedule.log" 2>&1; then
    echo >&2 "Invalid archive schedule should fail startup"
    exit 1
fi
grep -q 'MATOMO_ARCHIVE_SCHEDULE must be a valid five-field numeric cron schedule' \
    "$temporary/invalid-schedule.log"
if ! matomo_exec_www_data php console diagnostics:run \
    --matomo-domain=http://127.0.0.1 \
    > "$temporary/status-report" 2>&1; then
    cat "$temporary/status-report" >&2
    echo >&2 "Matomo status report failed"
    exit 1
fi
if grep -Eiq '(^|[^[:alpha:]])ERROR([^[:alpha:]]|$)|[0-9]+ errors detected' \
    "$temporary/status-report"; then
    cat "$temporary/status-report" >&2
    echo >&2 "Matomo status report contains errors"
    exit 1
fi
# The English locale leaves only HTTP/SSL and missing-GeoIP advisories.
warning_count="$(grep -Eio '(^|[^[:alpha:]])WARNING([^[:alpha:]]|$)' \
    "$temporary/status-report" | wc -l | tr -d '[:space:]')"
if [ "$warning_count" -ne 2 ] \
    || ! grep -Fq 'Forced SSL Connection: WARNING' "$temporary/status-report" \
    || ! grep -Fq 'Geolocation: WARNING' "$temporary/status-report"; then
    cat "$temporary/status-report" >&2
    echo >&2 "Matomo status report contains unexpected warnings"
    exit 1
fi

compose cp "$root/tests/fixtures/ImageTest/asset.js" matomo:/var/www/html/tmp/private.js
access_policy
http_status "/matomo.php?idsite=1&rec=1&url=https%3A%2F%2Fexample.invalid%2F" 200

cp "$root/tests/fixtures/replacement.config.ini.php" "$temporary/config/new.config.ini.php"
mv "$temporary/config/new.config.ini.php" "$temporary/config/common.config.ini.php"
matomo_exec_www_data php console core:clear-caches
probe en replacement

matomo_exec_www_data sh -c '
    printf "window.persisted = true;\n" > /var/lib/matomo/tagmanager/container_image_test.js
    printf "{\"persisted\":true}\n" > /var/lib/matomo/tagmanager/container_image_test.json
    printf "window.preview = true;\n" > /var/lib/matomo/tagmanager/container_image_test_preview.js
    printf "private\n" > /var/lib/matomo/geoip/private.mmdb
    cp /var/www/html/plugins/Morpheus/images/logo.svg /var/lib/matomo/misc/user/logo.svg
'
compose cp "$root/tests/fixtures/ImageTest/asset.js" matomo:/var/lib/matomo/misc/user/asset.js
compose cp "$root/tests/fixtures/ImageTest/private.php" matomo:/var/lib/matomo/misc/user/private.php
compose cp "$root/tests/fixtures/ImageTest/private.php" matomo:/var/lib/matomo/tagmanager/private.php
cache_control /js/container_image_test.js 'max-age=60, must-revalidate'
cache_control /js/container_image_test.json 'max-age=60, must-revalidate'
http_status /tagmanager/container_image_test.js 403
http_status /js/private.php 403
http_status /tagmanager/private.php 403
http_status /misc/user/asset.js 200
http_status /misc/user/private.php 403
http_status /misc/user/logo.svg 200
cache_control /js/container_image_test_preview.js 'private, no-cache, no-store'

"$runtime" build --platform "$platform" --build-arg "IMAGE=$image" -t "$upgrade" -f "$root/tests/fixtures/upgrade.Dockerfile" "$root/tests/fixtures"
compose stop matomo >/dev/null
printf 'add_header X-Image-Test "custom-config" always;\n' > "$temporary/nginx-conf/custom.conf"
printf 'add_header X-Image-Second "second-config" always;\n' > "$temporary/nginx-conf/second.conf"
printf 'invalid_nginx_directive on;\n' > "$temporary/nginx-conf/ignored.txt"
start "$upgrade"
access_policy
if ! tr -d '\r' < "$temporary/headers" | grep -qix 'X-Image-Test: custom-config'; then
    echo >&2 "Custom nginx configuration was not applied"
    exit 1
fi
if ! tr -d '\r' < "$temporary/headers" | grep -qix 'X-Image-Second: second-config'; then
    echo >&2 "Second nginx configuration was not applied"
    exit 1
fi
compose cp "$root/tests/config.php" matomo:/tmp/image-config-test.php
probe en replacement upgraded
matomo_exec_www_data php console core:update --yes
matomo_exec_www_data php console custom-matomo-js:update
cache_control /js/container_image_test.js 'max-age=60, must-revalidate'
cache_control /js/container_image_test.json 'max-age=60, must-revalidate'
cache_control /js/container_image_test_preview.js 'private, no-cache, no-store'
http_status /misc/user/logo.svg 200
http_status /tmp/private.js 403
http_status /misc/user/asset.js 200
http_status /misc/user/private.php 403
matomo_exec test -f /var/lib/matomo/geoip/private.mmdb
matomo_exec test ! -e /var/www/html/tmp/private.js

printf 'add_header X-Image-Test "replacement" always;\n' > "$temporary/nginx-conf/new.conf"
mv "$temporary/nginx-conf/new.conf" "$temporary/nginx-conf/custom.conf"
compose restart matomo >/dev/null
port="$(compose port matomo 80 | head -n 1 | sed 's/.*://')"
url="http://127.0.0.1:$port"
attempt=0
until curl -fsS -D "$temporary/headers" -o /dev/null "$url/matomo.js" \
    && tr -d '\r' < "$temporary/headers" | grep -qix 'X-Image-Test: replacement'; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 30 ] || { echo >&2 "nginx did not load the replacement configuration"; exit 1; }
    sleep 1
done

compose rm -sf matomo >/dev/null
write_compose "$image"
printf 'invalid_nginx_directive on;\n' > "$temporary/nginx-conf/custom.conf"
if compose run --rm --no-deps matomo > "$temporary/invalid.log" 2>&1; then
    echo >&2 "Invalid nginx configuration should fail"
    exit 1
fi
grep -q 'invalid_nginx_directive' "$temporary/invalid.log"
printf 'extension = /definitely/missing/matomo-test.so\n' > "$temporary/php-conf/custom.ini"
if compose run --rm --no-deps matomo true > "$temporary/invalid-php.log" 2>&1; then
    echo >&2 "Invalid PHP configuration should fail"
    exit 1
fi
rm "$temporary/php-conf/custom.ini"
mkdir "$temporary/plugins/CoreHome"
if compose run --rm --no-deps matomo true > "$temporary/invalid.log" 2>&1; then
    echo >&2 "Bundled plugin collision should fail startup"
    exit 1
fi
grep -q 'conflicts with a bundled plugin' "$temporary/invalid.log"
rmdir "$temporary/plugins/CoreHome"
cp "$root/tests/fixtures/ImageTest/private.php" "$temporary/config/common.config.ini.php"
if compose run --rm --no-deps matomo true > "$temporary/invalid.log" 2>&1; then
    echo >&2 "Malformed configuration should fail startup"
    exit 1
fi
grep -q 'Syntax error in INI configuration' "$temporary/invalid.log"

echo "Image integration tests passed."
