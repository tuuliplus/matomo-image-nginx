# Matomo Image nginx

An image-managed Matomo installation for Docker and Podman, based directly on the official
`php:8.4.28-fpm-alpine3.25` image and served by the official `nginx` image.
PHP's patch version is pinned so upgrades are deliberate. Images are built for
the latest stable **Matomo 5** release (baseline **5.14.3**) and the latest
stable Matomo release (baseline **6.0.0**).

```text
ghcr.io/tuuliplus/matomo-image-nginx:matomo-6-image-0.1
ghcr.io/tuuliplus/matomo-image-nginx:matomo-5-image-0.1
```

Tags identify Matomo's version separately from this image's version. The image
is in initial development; compatibility within its `0.1` line is best effort,
not guaranteed. Images are published after CI passes, not simply because an
upstream tag exists, so a new Matomo release may not be available immediately.

Matomo runs in two containers:

- `matomo` runs this image: PHP-FPM with Matomo's code, as the unprivileged
  `www-data` user. Console commands use the same service.
- `web` runs the official `nginx` image. It reads Matomo's files and its site
  configuration directly from this image through Compose image mounts, so the
  code is not copied into a volume and always matches the `matomo` service.

The site configuration,
[`image/nginx/default.conf.template`](image/nginx/default.conf.template), is a
copy of
[Matomo's own nginx example for containers](https://github.com/matomo-org/docker/blob/master/.examples/nginx/matomo.conf),
edited for this image; see
[Default Access Policy and Design Choices](#default-access-policy-and-design-choices).

## Contents

- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Image Tags](#image-tags)
- [Updating Matomo](#updating-matomo)
- [Scheduled Archiving](#scheduled-archiving)
- [Configuration and Storage](#configuration-and-storage)
  - [Podman](#podman)
  - [Custom nginx Configuration](#custom-nginx-configuration)
  - [Custom PHP Configuration](#custom-php-configuration)
  - [Custom Plugins](#custom-plugins)
    - [ExtraTools Compatibility](#extratools-compatibility)
- [Building Locally](#building-locally)
- [Testing](#testing)
- [Default Access Policy and Design Choices](#default-access-policy-and-design-choices)
- [Configuration Rationale](#configuration-rationale)
- [Upstream References and Licenses](#upstream-references-and-licenses)

## Requirements

To run the example, install one of these:

- Docker Engine with Docker Compose v2, invoked as `docker compose`.
- Podman with [podman-compose](https://github.com/containers/podman-compose);
  see [Podman](#podman).

The `web` service mounts two folders from the Matomo image with Compose
`type: image` volumes, which need recent releases. Docker Engine 29.0 or later
is required: earlier releases refuse a second mount of the same image and stop
`web` from starting with "mount already exists with name". This project is
tested with Docker Engine 29.10 with Compose 5.8, and with rootless Podman 6.2
with podman-compose 1.6.

## Quick Start

The Quick Start uses the files in the [example folder](./example/). Run all
commands in this section from that folder. First, copy the environment file:

```sh
cd example
cp .env.example .env
```

Replace the password placeholders in `.env` with two different, strong passwords.
The example `.env` sets the required `MATOMO_ARCHIVE_SCHEDULE` to every five
minutes. Change it there to use another supported cron schedule; production
deployments may prefer a less frequent schedule to reduce load.

Copy the example to your own ignored deployment file:

```sh
cp compose.example.yaml compose.yaml
```

It selects `matomo-6.0.0-image-0.1.0`; you can update `x-matomo-image` to any
available newer tag of your choice. Then start the services:

```sh
docker compose up -d --pull always
```

The included `plugins/` directory is ready for custom plugins; its contents
other than `.gitkeep` are ignored by Git.

Open <http://localhost> locally, or `http://your-server` on a remote
server, and complete Matomo's installer. The example uses Matomo's native
`MATOMO_DATABASE_*` environment variables to prefill these database settings
(the password is masked in the form):

| Setting | Value |
| --- | --- |
| Server | `database` |
| Database | `matomo` |
| User | `matomo` |
| Password | The value of `MATOMO_DB_PASSWORD` |
| Database engine | `MariaDB` |

The database may take a few seconds to initialize. The Compose example's `web`
service publishes HTTP on port 80 on all network interfaces, **including the
installer**. Anyone who can reach that port can access the unfinished installer.
Matomo's System Check requests some of Matomo's own addresses to confirm that
private folders are blocked. It sends them from the `matomo` container, which
reaches nginx through your public address but not through `localhost`; when
testing at <http://localhost>, those checks report that they could not connect.
The database port is not published. This is a starting point, not a
complete production deployment. Put a TLS reverse proxy in front, configure
trusted hosts and proxy headers for your deployment, and back up both persistent
volumes.

After completing the installer, check **Matomo → Diagnostic → System Check**
for the archiver status. With the example schedule, the next run starts within
five minutes; earlier runs may have failed before installation was complete.

MariaDB and nginx use exact version tags rather than moving series tags, so
they change only when you update them. Dependabot proposes updates for both in
the example. Recreate the changed service after updating its tag.

## Image Tags

Each published tag names both the Matomo release and this image's version. For
example, a release with Matomo `6.0.0` and image `0.1.1` has these tags:

| Tag | Tracks |
| --- | --- |
| `matomo-6.0.0-image-0.1.1` | This exact combined release; not moved by the workflow |
| `matomo-6.0-image-0.1` | Matomo `6.0.x` and image `0.1.x` |
| `matomo-6-image-0.1` | Matomo `6.x.x` and image `0.1.x` |

Convenience tags select the numerically newest available Matomo release, then
the newest image version within the specified range. Before image version 1.0,
both convenience tags use the image's minor line as the compatibility boundary;
after 1.0, a major tag such as `matomo-6-image-1` follows image `1.x.x`, while
a minor tag such as `matomo-6.0-image-1.2` follows image `1.2.x`. They can
move as new releases are published; they do not prevent breaking changes in
Matomo itself.
The workflow tracks Matomo 5 and the current stable release, not every older
patch or intermediate major. An older combination might never be published or
receive new image updates. The workflow does not publish `latest` or
unqualified Matomo version tags. If only Matomo 5 has a new release, it can
appear newest in GHCR; select a tag explicitly rather than relying on that display.

> **Pre-1.0 compatibility:** Compatibility within an image minor line such as
> `0.1.x` is best effort, not a guarantee.

A new release pulls the pinned PHP tag and installs current Alpine packages
needed for the build. Consequently, two Matomo releases with
the same image version can contain different Alpine package updates. Tests
reduce but cannot eliminate the risk of incompatibility. Alpine fixes are not
rolled out until a new Matomo or image release triggers a build.

Each image version has a GitHub release named after its `image-v*` tag, such as
`image-v0.2.0`, listing the image changes since the previous release.
Matomo-only rebuilds keep the same image version and release. See
[RELEASING.md](RELEASING.md) for how image versions are chosen, tested and
published.

## Updating Matomo

The image's default configuration disables Matomo's web-UI code updater
(`enable_auto_update = 0` in
[`image/common.config.ini.php`](./image/common.config.ini.php)). Update Matomo
by replacing the image. For routine deployments, specify a Matomo version tag,
such as `ghcr.io/tuuliplus/matomo-image-nginx:matomo-5.14.3-image-0.1.0`,
choosing a combination that has been published. Exact combined release tags
are not moved by the publishing workflow; convenience tags such as
`matomo-5-image-0.1` can move. See
[Image Tags](#image-tags) for the available tags and their
compatibility limits.

Compose normally reuses locally cached images for versioned tags, so
`docker compose up -d` alone does not fetch a newer release behind a moving
convenience tag. Always pull when applying updates: use `docker compose up -d
--pull always`, or explicitly pull before recreating services as shown below.
Compose recreates containers whose image changed; persistent volumes are
preserved.

For general release planning, maintenance-window, database-backup, and
migration guidance, follow Matomo's [upgrade guide](https://matomo.org/faq/on-premise/how-to-upgrade-matomo-to-the-latest-release/)
and [Docker deployment guide](https://matomo.org/faq/how-to-install/install-matomo-with-docker/).
The steps below cover this image's example Compose services and persistent state.

1. Choose a compatible Matomo and custom-plugin release, then set the image
   tag or digest in `x-matomo-image`.
2. Validate the Compose file and pull the image before the maintenance window:

```sh
docker compose config -q
docker compose pull web matomo archiver
```

3. Stop the web server, Matomo and the archiver, including any other Matomo
   replicas and archivers. Optionally block public traffic at your proxy or firewall if
   you want to finish tracker regeneration and verification before accepting
   requests after Matomo restarts. For the example Compose stack:

```sh
docker compose stop web matomo archiver
```

4. Back up the database and this image's `/var/lib/matomo` state volume while
   Matomo is stopped. Store backups separately and protect them because they
   contain sensitive data.

5. Run the database migration **once** in a one-off container using the pulled
   image. This keeps the web service stopped while migrating, without starting
   the web server or publishing a web port. The image does not run database migrations
   at startup:

```sh
docker compose run --rm --no-deps matomo console core:update --yes
```

6. Start Matomo and the web server with the new image, regenerate the tracker,
   and check the services:

```sh
docker compose up -d --force-recreate matomo web
docker compose exec matomo console custom-matomo-js:update
docker compose ps matomo web
docker compose logs --tail=100 matomo web
```

After verifying Matomo, restart the archiver:

```sh
docker compose up -d --force-recreate archiver
```

If you blocked public traffic, restore it after verification. Otherwise, the
example's published port 80 accepts requests as soon as `web` starts. No
separate traffic block is needed while Matomo is stopped. If the migration
fails, leave Matomo and archiving stopped and follow Matomo's recovery guidance.

The two tracker files, `matomo.js` and `piwik.js`, are kept in saved data
(`/var/lib/matomo/tracker`) so Matomo can add plugin tracker code to them and
nginx can serve the result. New saved data starts with the release's copies.
After an upgrade, the saved copies still contain the previous release's tracker
until Matomo rewrites them: after a database update, when plugins change, and
in its hourly scheduled task, which the archiver runs. The regeneration command
above updates them immediately. GeoIP downloads, custom logos and generated Tag
Manager files also survive recreation. Tag Manager retains its standard `/js/`
public URLs; a dedicated storage directory and nginx alias separate generated
containers from the upstream JavaScript shipped in each release.

**Optional digest pinning:** Exact release tags are not moved by the workflow.
For content-based verification even if a registry tag is changed, run
`docker buildx imagetools inspect ghcr.io/tuuliplus/matomo-image-nginx:matomo-5.14.3-image-0.1.0`.
Use its reported digest in Compose instead of the tag, for example
`ghcr.io/tuuliplus/matomo-image-nginx@sha256:<digest-from-inspect>`. Replace
the placeholder with the full digest. A digest identifies the image content
even if a registry tag is changed or deleted.

## Scheduled Archiving

This image disables browser-triggered archiving by default
(`enable_browser_archiving_triggering = 0`), so keep a scheduled archiver
enabled to generate reports.

The Compose example includes an `archiver` service that runs Matomo's archive
command as `www-data` with
[supercronic](https://github.com/aptible/supercronic), a cron program made for
containers, using the required `MATOMO_ARCHIVE_SCHEDULE` from `.env`. Alpine's
BusyBox cron is not used because it must run as root to start jobs. The example
schedule runs every five minutes; use a five-field cron schedule such as
`*/15 * * * *` to run every 15 minutes. The service shares the `matomo`
service's state, configuration and custom plugins. Schedules use the container's
timezone (UTC by default). Output and errors from each run appear in
`docker compose logs archiver`; no output is expected before the first run. If a
run is still going when the next one is due, supercronic skips the new one.
For deployments without the example service, schedule the command separately:

```sh
docker compose exec matomo console core:archive --url=https://analytics.example.com/
```

Ensure the scheduled command succeeds before relying on archived reports.

## Configuration and Storage

Only application **state**, not application code, is persistent:

| Container path | Purpose | Mount |
| --- | --- | --- |
| `/var/lib/matomo` | Installation config, GeoIP databases, published Tag Manager containers, custom logos, tracker files | Writable named volume; read-only in `web` |
| `/etc/matomo` | Operator-supplied `common.config.ini.php` | Read-only host directory |
| `/opt/matomo/plugins` | Custom plugin directories | Read-only host directory |
| `/etc/nginx/custom-conf` (`web` service) | Optional additional nginx configuration for Matomo's site | Read-only host directory |
| `/usr/local/etc/php/custom-conf` | Optional additional PHP `.ini` configuration | Read-only host directory |
| `/var/www/html` | Matomo release, bundled plugins and upstream defaults | **Do not mount**; `web` mounts it from the image |
| `/var/www/html/tmp` | Caches, sessions, temporary assets and logs | Container-local; do not persist across image upgrades |

Matomo's supported `PIWIK_USER_PATH` separates installation state from the
release. Configuration uses Matomo's native precedence, lowest to highest:

1. The image's unmodified `config/global.ini.php`.
2. `/etc/matomo/common.config.ini.php`, linked into the state config directory.
3. `/var/lib/matomo/config/config.ini.php`, maintained by Matomo's installer,
   administration screens and CLI.

Unspecified settings continue to inherit new defaults from each Matomo release.
Arrays are **replaced**, not concatenated. Common configuration does not override
an explicit value already stored in local configuration: remove that local key
using `console config:delete` if you want the common value to take effect.
There is no custom INI merger, environment-to-config generator, or config
fragment ordering to maintain.

Only `common.config.ini.php` from the mounted configuration folder is linked
into Matomo and loaded as common settings. Additional files placed in that
folder are not automatically linked, loaded or merged. Put custom settings in
`common.config.ini.php` rather than splitting them across multiple files.

Edit the supplied `example/config/common.config.ini.php`, keeping its PHP exit header:

```ini
; <?php exit; ?> DO NOT REMOVE THIS LINE
[General]
enable_auto_update = 0
enable_browser_archiving_triggering = 0
```

The image has its own default configuration in
[`image/common.config.ini.php`](./image/common.config.ini.php). The example
config starts with the same settings but is independent: editing it does not change
the image or include deployment settings in the build.

Mount the **directory**, not individual files, so the container sees updated
config when an editor or deployment tool replaces a file. This is especially
important in production, where deployments commonly replace files rather than
edit them in place. Matomo can pick up common configuration changes on
subsequent requests, so recreating the container is not normally required just
to apply them. Recreating the `matomo` container acts as a restart and can be useful
if a long-running process retains loaded settings or PHP OPcache is configured
not to revalidate changed files:

```sh
docker compose up -d --force-recreate matomo
```

`compose up -d` alone does not necessarily recreate an unchanged service when
only a host file's contents change. An empty `/etc/matomo` directory
(no `common.config.ini.php` file) is supported and falls back to upstream defaults.
Invalid common INI and conflicting custom plugins fail startup explicitly.

The image runs as `www-data` (UID/GID 82, Alpine's standard) and never needs
root. A new named volume copies the ownership of the image's `/var/lib/matomo`,
so it belongs to `www-data` automatically. If you use a host folder or a volume
created by another image instead, make it belong to UID and GID 82 first, for
example with `sudo chown -R 82:82 <folder>`; otherwise the container stops with
a message saying so. Keep the read-only host mounts readable by UID 82, and the
plugins folder also readable by the nginx image's `nginx` user (UID 101). Treat
state configuration as trusted and secret: it contains database credentials and
Matomo's salts.

Console commands run as `www-data` by default, including with
`docker compose exec` and `docker compose run`, so files Matomo creates always
have the right owner. Both `console` and `php console` work. Do not run them
with `--user root`: files created as root can stop Matomo from updating them.

### Podman

The example works with rootless Podman. Nothing in it needs root, and nginx
uses the DNS server of whichever runtime starts it. Two settings differ from
Docker:

- **Use podman-compose.** Docker Compose can talk to Podman, but it refuses
  image mounts there, because Podman's Docker-compatible interface reports an
  older Docker version. `podman compose` uses Docker Compose when both are
  installed; select podman-compose with `PODMAN_COMPOSE_PROVIDER=podman-compose`
  or run `podman-compose` directly.
- **Set `IMAGE_SUBPATH_PREFIX=/` in `.env`.** Podman requires paths inside an
  image mount to start with `/`, while Docker rejects that, so the example adds
  the prefix from this setting.

On macOS and Windows, Podman runs containers in a virtual machine and shares
host folders with it. With Podman 6.2 on macOS, a file replaced in a shared
folder, as editors and deployment tools do, disappeared inside the container
until it was restarted. Podman on Linux uses the folders directly and is not
affected.

For SELinux, the example's mount options still apply: `:Z` labels a mount for
one container, and `:z` shares it. The example uses `:z` for `config` and
`plugins`, which several services mount, and `:Z` for the optional nginx and PHP
configuration directories, which only one service mounts. These options relabel
host paths, so use them only with dedicated deployment directories.

## Custom nginx Configuration

To add nginx settings without replacing the image's configuration, add `.conf`
files to the included `example/nginx-conf` directory. Its contents other than
`.gitkeep` are ignored by Git. For example, `example/nginx-conf/custom.conf` could
contain:

```nginx
add_header X-Content-Type-Options "nosniff" always;
```

Uncomment the optional `nginx-conf` directory mount in the `web` service of
your Compose file, then validate and recreate the service:

```sh
docker compose run --rm --no-deps web nginx -t
docker compose up -d --force-recreate web
```

nginx includes the directory's `.conf` files at the end of Matomo's `server`
block, so they can contain directives that are valid there, such as
`add_header`, `location` blocks and settings like `client_max_body_size`; an
empty or absent directory is allowed. Invalid configuration prevents nginx from
starting, which stops the `web` container. Restart `web` after edits because
nginx loads settings at startup. The directory mount keeps replacement files
visible inside the container. Custom directives are trusted and can override or
weaken the access rules. Do not mount over `/etc/nginx/templates`, as that
would hide Matomo's site configuration.

nginx's own defaults apply where Matomo's example sets nothing. For example,
request bodies are limited to 1 MB; raise `client_max_body_size` here if large
bulk tracking requests or uploads are rejected with status 413.

nginx only adds a `server`-level `add_header` to responses from locations that
add no headers of their own. Matomo's example adds caching headers to static
files, so its security headers, and yours, are missing from those responses. To
add them everywhere, put `add_header_inherit merge;` in your custom
configuration.

nginx matches regular-expression `location` blocks in the order they appear and
uses the first match, so a custom regular-expression location is checked after
all of Matomo's and the image's rules. Use an exact (`=`) or prefix location
(with `^~` to skip the regular-expression checks) when a custom location must
take precedence.

The example uses the official image's `alpine-slim` variant, as Matomo's
example does. The `alpine` variant adds nginx's optional dynamic modules.

## Custom PHP Configuration

To add PHP settings without replacing the image's `matomo.ini`, add `.ini`
files to the included `example/php-conf` directory. Its contents other than
`.gitkeep` are ignored by Git. For example, `example/php-conf/custom.ini` could contain:

```ini
memory_limit = 512M
```

Uncomment the optional `php-conf` directory mount in the example Compose file,
then recreate the service so Compose applies the mount:

```sh
docker compose up -d --force-recreate matomo
docker compose exec matomo php -r 'echo ini_get("memory_limit"), PHP_EOL;'
```

PHP reads the directory's `.ini` files itself, after the image's settings,
through PHP's `PHP_INI_SCAN_DIR` setting. This applies to PHP-FPM and to
console commands. PHP-FPM reads its configuration when it starts, so restart the
container after adding, changing, or removing `.ini` files for the changes to
take effect:

```sh
docker compose restart matomo
```

Recreation is only needed if you change the Compose mount or the image. PHP
only warns about invalid settings, so the container checks them at startup and
stops instead of running without them. Mount the directory, not one file.

## Custom Plugins

Use this layout on the host:

```text
plugins/
  ExamplePlugin/
    plugin.json
    ExamplePlugin.php
  AnotherPlugin/
    plugin.json
    AnotherPlugin.php
```

Matomo's native `MATOMO_PLUGIN_DIRS` loads bundled plugins from the image and
custom plugins from `/opt/matomo/plugins`. The `web` service mounts the same
folder and serves allowed custom assets under `/custom-plugins/` through a link
in the release folder. No bundled plugin directory is hidden by a mount.
Custom plugins cannot replace bundled plugin names, and top-level symlink
plugins are rejected to avoid ambiguous mount targets.

Mounting a plugin does not activate it. For a compatible plugin:

```sh
docker compose exec matomo console plugin:activate ExamplePlugin
docker compose exec matomo console custom-matomo-js:update
```

The second command regenerates `matomo.js` to include plugin tracker JavaScript;
it is not a configuration reload. Use it when plugin tracker code needs
regenerating, such as after changing a plugin's `tracker.js`.

Keep plugin releases pinned on the host. Recreate the service and run
`core:update --yes` after replacing an activated plugin. Run
`custom-matomo-js:update` if that plugin's `tracker.js` changed. Deactivate a
plugin before removing its directory. Some plugins assume they are under
`/plugins/` or need extra extensions; check compatibility with external plugin
directories. Direct PHP endpoints inside plugin directories are not exposed by
the default access policy.

### ExtraTools Compatibility

The image supplies ExtraTools' requested dependencies:

- Alpine's `mariadb-client`, providing MySQL-compatible clients from MariaDB:
  `mysql`, `mysqldump`, `mysqladmin` and `mariadb-dump`. These are not
  Oracle's MySQL client distribution.
- PHP JSON, which is built into PHP 8 and is verified during the build.

ExtraTools is currently not available for Matomo 6. Check its upstream
documentation for current compatibility and requirements before using it.

## Building Locally

To build locally instead of pulling from GHCR:

```sh
docker build --pull -t matomo-image-nginx:local .
```

Set `x-matomo-image` in your Compose file to `matomo-image-nginx:local`; the `web` service mounts from the same image. A specific
release can be built with `--build-arg MATOMO_VERSION=5.14.3`; the default local
build stays at the Matomo 6 baseline in the Dockerfile, whereas publishing CI
resolves both the latest Matomo 5 and current stable releases.

Both build stages use the shared `PHP_IMAGE` build argument in the Dockerfile,
so changing the base image only requires one edit there.

## Testing

Install the release tooling and run the unit tests with the Node.js version
from [.nvmrc](.nvmrc) (`nvm use` to select it).
The version-history tests require the full repository history.
The image integration tests require `sh`, `jq`, `curl`, `openssl` and either
Docker with a Compose version that supports image mounts, or Podman with
podman-compose. For Podman, build or load the test image into Podman first,
and run the test on Linux (on macOS, inside `podman machine ssh`), because
replaced files in folders shared from macOS do not reach the containers.

```sh
npm ci --ignore-scripts
node --test tests/resolve-version.test.mjs tests/workflow.test.mjs
docker build --pull -t matomo-image-nginx:test .
sh tests/image.sh matomo-image-nginx:test
docker build --pull --build-arg MATOMO_VERSION=5.14.3 -t matomo-image-nginx:test-5 .
sh tests/image.sh matomo-image-nginx:test-5
# With Podman:
podman build --pull -t matomo-image-nginx:test .
CONTAINER_RUNTIME=podman PODMAN_COMPOSE_PROVIDER=podman-compose sh tests/image.sh localhost/matomo-image-nginx:test
```

The integration test creates and removes its own containers, network and state
volume using the services in `example/compose.example.yaml` and an isolated
Compose project. It generates a temporary Compose file using the test image,
temporary host directories, and an ephemeral host port, leaving the example
unchanged. It checks:

- PHP/client availability and installer access.
- PHP-FPM, console commands and the archiver running as `www-data`.
- A real MariaDB installation and CLI migrations.
- Plugin activation and autoloading, and nginx serving the regenerated tracker.
- Common/local configuration precedence.
- A Matomo status report with no errors.
- Atomic directory-mounted configuration replacement.
- HTTP denies and allowed assets.
- Persistent generated files.
- Recreation with a derivative image containing a new default and
  directory-mounted nginx settings, including an atomic file replacement.
- Startup failures for invalid nginx and INI configuration and plugin
  collisions.

The derivative-image check tests
upgrade storage semantics, not a migration between two real Matomo releases;
future release builds run the same acceptance tests.

## Default Access Policy and Design Choices

- nginx and PHP-FPM run in separate containers, each with its official
  image's normal main process, so no custom process supervisor is needed and
  each can be restarted, updated and logged on its own. The `web` container
  mounts Matomo's code from the image rather than from a shared volume, so an
  image upgrade cannot leave old code behind in a volume.
- nginx does not read Matomo's `.htaccess` files. The site configuration,
  [`image/nginx/default.conf.template`](image/nginx/default.conf.template), is a
  copy of
  [Matomo's nginx example for containers](https://github.com/matomo-org/docker/blob/master/.examples/nginx/matomo.conf)
  that this project maintains. Matomo rarely changes that
  example (two commits, in 2019 and 2025) and does not publish nginx rules with its
  releases, so the copy is not updated automatically. Comments in the file name
  the commit it was copied from and mark each change, so it can be compared
  when Matomo changes its example. Matomo's rules: only Matomo's PHP entry points (`index.php`, `matomo.php`,
  `piwik.php`, `js/index.php` and the Heatmap plugin's `configs.php`) run; all
  other PHP files are denied. `config`, `tmp`, `core` and `lang` are denied,
  and library, plugin and `misc` folders serve only Matomo's list of static
  file types. HTTPS and its redirect are left to a reverse proxy. Matomo's
  web-cron entrypoint `misc/cron/archive.php` is not reachable; use the
  `archiver` service.
- Changes to Matomo's example:
  - nginx looks up the PHP service with the container's own DNS server instead
    of Docker's fixed `127.0.0.11`, which Podman does not use. The file is a
    template: the nginx image's standard startup fills in the DNS server from
    `/etc/resolv.conf` and replaces its placeholder site with the result.
  - PHP requests go to the `matomo` service instead of the example's `app`.
  - Matomo's rule for Tag Manager previews in `js/` is replaced by the Tag
    Manager rules below, and the additions below are placed before or after
    Matomo's rules as their comments explain.

  The image ships the file in `/usr/local/share/matomo/nginx`, which `web`
  mounts as `/etc/nginx/templates`.
- Required additions: Tag Manager containers are saved in
  `/var/lib/matomo/tagmanager`, because the code is read-only, and served at
  their usual `/js/container_*` addresses through an nginx alias. Published
  containers use `Cache-Control: max-age=60, must-revalidate`, limiting browser
  reuse to one minute before checking for updates; previews use Matomo's
  `private, no-cache, no-store` policy. Custom plugins, served through the
  `/var/www/html/custom-plugins` link to `/opt/matomo/plugins`, get the same
  rules as bundled plugins: static files are public, everything else is denied.
- Optional hardening: hidden files and folders, such as `.git` in a plugin
  checkout, are denied (the example only denies `.ht` files), and
  `server_tokens off` hides nginx's version in headers and error pages.
  Directory listing is off by nginx's default. Logos are covered by the
  example's `misc` rules: allowed static files are public and PHP files remain
  denied.
- PHP-FPM listens on port 9000 on the Compose network, as in the base image, so
  the `web` container can reach it. The port is not published. Any container on
  the same network could send it requests directly, bypassing nginx's rules, so
  keep unrelated containers off that network. PHP-FPM's `clear_env` is turned
  off so Matomo receives the container environment, including
  `MATOMO_PLUGIN_DIRS` and the installer's `MATOMO_DATABASE_*` values.
- PHP-FPM, console commands and the archiver run as `www-data`. PHP-FPM logs a
  notice at startup that its pool's `user` and `group` settings are ignored
  when it does not start as root; this is expected.
- Matomo code and bundled plugins are root-owned and not writable by PHP.
  Matomo's own `Filechecks::canAutoUpdate()` therefore rejects code updates,
  independently of an operator overriding `enable_auto_update`. Writable state,
  temporary files and generated tracker JavaScript are deliberate exceptions.
- The official PHP production INI is retained; the small overlay sets Matomo's
  256 MiB memory limit and hides PHP identification. OPcache uses PHP's defaults,
  including timestamp validation for host-mounted plugins, rather than redundant
  overrides that could drift from upstream.
- Only common PHP extensions (`bcmath`, GD, `mysqli`, `pdo_mysql`, ZIP) are
  added. JSON, `mbstring` and OPcache are supplied by the PHP image. Optional LDAP, Redis,
  APCu and a compiled GeoIP extension are not installed without a demonstrated
  need; Matomo's default file cache and pure-PHP GeoIP reader remain available.
- Matomo's release archive is verified with its pinned signing-key fingerprint
  `F529A27008477483777FC23D63BB30D0E5D2C749`. Downloads and signature failures
  stop the build. GnuPG stays in a separate build stage; added extension build libraries
  are removed from the runtime image.
- The `web` service's health check in the Compose example verifies HTTP
  delivery of the tracker script by nginx. It is a web-server liveness check,
  **not** proof of PHP-FPM or database connectivity or successful migrations.
  Monitor tracking and database health separately. The image itself has no
  health check, as PHP-FPM does not answer HTTP.

These are filesystem and HTTP-access protections, not a guarantee against every
vulnerability. Mounted PHP plugins are trusted executable code. Host access,
database security, TLS, backups and timely updates remain operator responsibilities.

## Configuration Rationale

The Dockerfiles, nginx/PHP/Matomo settings, Compose example, ignore files and
GitHub configuration contain comments beside each directive or field explaining
both its purpose and the reason it is present. Comments on section headers also
explain the scope of the enclosed settings; closing delimiters and continuation
lines are syntax, not additional configuration. Workflow shell commands are
explained beside the commands, with multi-line arguments described before the
command so comments cannot break shell line continuations.

The two Matomo PHP configuration hooks are annotated too. Entrypoint,
release-selection and test programs are executable code rather than configuration;
their implementation is not commented line by line.

### JSON Test-Plugin Metadata

JSON does not permit comments, so the fields in
[`tests/fixtures/ImageTest/plugin.json`](tests/fixtures/ImageTest/plugin.json)
are documented here instead of adding invalid comments or nonstandard keys:

| Field | Purpose and reason |
| --- | --- |
| Top-level object | Supplies the single plugin metadata object Matomo reads during discovery and activation. |
| `name: "ImageTest"` | Matches the fixture directory and PHP class namespace so the external-plugin activation test discovers the intended plugin. |
| `version: "1.0.0"` | Gives Matomo a stable fixture version for plugin installation/update bookkeeping; this is not a production plugin release. |
| `description` | Identifies the fixture as test-only in Matomo's plugin listing, avoiding confusion with a deployable plugin. |
| `require` | Groups compatibility constraints that Matomo evaluates before activation. |
| `require.matomo: ">=5.14.3,<7.0.0-b1"` | Explicitly allows both supported major versions; Matomo otherwise infers an upper bound from the minimum. |

## Upstream References and Licenses

- [Official Matomo FPM Alpine Dockerfile](https://github.com/matomo-org/docker/blob/master/fpm-alpine/Dockerfile):
  PHP baseline, extensions and signature verification.
- [Matomo's nginx example for containers](https://github.com/matomo-org/docker/tree/master/.examples/nginx):
  the site configuration and the two-container layout. Matomo's general
  [nginx configuration](https://github.com/matomo-org/matomo-nginx) has the
  same rules for servers outside containers.
- [Matomo configuration chain](https://github.com/matomo-org/matomo/blob/6.0.0/core/Application/Kernel/GlobalSettingsProvider.php)
  and [INI merge semantics](https://github.com/matomo-org/matomo/blob/6.0.0/core/Config/IniFileChain.php).
- [Native external plugin directories](https://github.com/matomo-org/matomo/blob/6.0.0/core/Plugin/Manager.php).
- [ExtraTools requirements](https://github.com/Digitalist-Open-Cloud/Matomo-Plugin-ExtraTools)

Matomo is GPL-3.0-or-later; its distribution licenses are retained in the image.
PHP, nginx, Alpine packages and other bundled dependencies retain their own
licenses. Corresponding Matomo source is available from its versioned
[upstream repository](https://github.com/matomo-org/matomo) and signed release
archives. Packaging files in this repository are licensed under MIT.
