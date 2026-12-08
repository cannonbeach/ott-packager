# fillet transcoder runtime image
#
# The base must be the same Ubuntu release as the machine that built
# fillet_transcode (the binary needs that release's glibc).  mkpkg.sh passes the
# build host's version; the default is Ubuntu 24.04 LTS (26.04 LTS also works).
#
# No CUDA image is needed: FFmpeg loads libcuda/libnvidia-encode from the driver,
# which the NVIDIA container toolkit mounts into the container
# (--gpus all, NVIDIA_DRIVER_CAPABILITIES must include "video").
ARG UBUNTU_VERSION=24.04
FROM ubuntu:${UBUNTU_VERSION}
LABEL maintainer="cannonbeachgoonie@gmail.com"
ENV NVIDIA_VISIBLE_DEVICES=all
ENV NVIDIA_DRIVER_CAPABILITIES=compute,video,utility
RUN apt-get update && \
    apt-get -y upgrade && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        net-tools iputils-ping tcpdump ca-certificates zlib1g libnuma1 libatomic1 libstdc++6 && \
    rm -rf /var/lib/apt/lists/*
COPY fillet_transcode /usr/bin/fillet_transcode
