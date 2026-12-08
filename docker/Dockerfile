# legacy single binary image (used by buildinstall.sh)
# see docker_transcode/Dockerfile for the notes on the base image and NVENC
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
COPY fillet /usr/bin/fillet
