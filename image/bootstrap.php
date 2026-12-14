<?php

// Matomo's bootstrap hook relocates mutable configuration to the persistent state volume.
// The document root stays in the image so release defaults and bundled code update together.
define('PIWIK_USER_PATH', '/var/lib/matomo');
