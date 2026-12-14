<?php

define('PIWIK_DOCUMENT_ROOT', '/var/www/html');
define('PIWIK_INCLUDE_PATH', PIWIK_DOCUMENT_ROOT);
require PIWIK_DOCUMENT_ROOT . '/bootstrap.php';
require PIWIK_DOCUMENT_ROOT . '/core/bootstrap.php';
(new Piwik\Application\Environment('cli'))->init();

$config = Piwik\Config::getInstance();
$config->database = array_replace($config->database, [
    'host' => getenv('MATOMO_DATABASE_HOST'),
    'username' => 'matomo',
    'password' => getenv('MATOMO_DATABASE_PASSWORD'),
    'dbname' => 'matomo',
    'tables_prefix' => 'matomo_',
    'charset' => 'utf8mb4',
    'collation' => 'utf8mb4_uca1400_ai_ci',
]);
$config->General['salt'] = bin2hex(random_bytes(16));
$config->General['installation_in_progress'] = 1;
$config->General['emails_enabled'] = 0;
$config->forceSave();

Piwik\Db::createDatabaseObject($config->database);
Piwik\DbHelper::createTables();
Piwik\DbHelper::createAnonymousUser();
Piwik\DbHelper::recordInstallVersion();

$manager = Piwik\Plugin\Manager::getInstance();
$manager->loadActivatedPlugins();
Piwik\Access::doAsSuperUser(function () use ($manager): void {
    $updater = new Piwik\Updater();
    $updates = $updater->getComponentUpdates();
    $result = $updater->updateComponents($updates);
    if (!empty($result['errors'])) {
        throw new RuntimeException(implode("\n", $result['errors']));
    }
    $manager->installLoadedPlugins();
    $users = Piwik\Plugins\UsersManager\API::getInstance();
    $users->addUser('image-test-admin', bin2hex(random_bytes(20)), 'image-test@example.invalid');
    $users->setSuperUserAccess('image-test-admin', true);
    Piwik\Plugins\SitesManager\API::getInstance()->addSite('Image test', 'https://example.invalid/');
});
Piwik\SettingsPiwik::overwritePiwikUrl('http://web/');
unset($config->General['installation_in_progress']);
$config->forceSave();
echo "Created a real Matomo database and installation.\n";
