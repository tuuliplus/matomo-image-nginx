<?php

return [
    // Keep caches local to each container so image replacement cannot reuse stale PHP caches.
    'path.tmp' => '/var/www/html/tmp',
    // Persist downloaded GeoIP databases without making the release's misc directory writable.
    'path.geoip2' => '/var/lib/matomo/geoip/',
    // Matomo prefixes this relative path with its document root; the symlink leads to state.
    'TagManagerContainerStorageDir' => '/tagmanager',
    // Preserve standard /js/container_* embed URLs using the matching nginx alias rule.
    'TagManagerContainerWebDir' => '/js',
];
