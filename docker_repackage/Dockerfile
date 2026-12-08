# fillet repackager runtime image
#
# The base must be the same Ubuntu release as the machine that built
# fillet_repackage (the binary needs that release's glibc).  mkpkg.sh passes the
# build host's version; the default is Ubuntu 24.04 LTS (26.04 LTS also works).
ARG UBUNTU_VERSION=24.04
FROM ubuntu:${UBUNTU_VERSION}
LABEL maintainer="cannonbeachgoonie@gmail.com"
RUN apt-get update && \
    apt-get -y upgrade && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        net-tools iputils-ping tcpdump ca-certificates zlib1g && \
    rm -rf /var/lib/apt/lists/*
COPY fillet_repackage /usr/bin/fillet_repackage
