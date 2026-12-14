# Default to the documented test image; the harness passes the image under test explicitly.
ARG IMAGE=matomo-image-nginx:test
# Derive from that image so the upgrade test changes only the shipped default configuration.
FROM ${IMAGE}
# The image's code belongs to root, so change it as root and then restore the image's user.
USER root
# Add a new section/key/value to image-owned defaults; the leading newline separates sections.
# Reusing the old state volume must still expose "from-new-image" to tests/config.php.
RUN printf '\n[ImageUpgradeTest]\nnew_default = "from-new-image"\n' >> /var/www/html/config/global.ini.php
USER www-data
