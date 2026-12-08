#!/bin/bash
#
# Builds the third party libraries used by fillet_transcode, in place, next to
# the fillet sources (./cbffmpeg, ./cbfdkaac, ./cblibcurl and, for software
# encoding, ./cbx264 and ./x265_3.0).
#
# Supported build hosts: Ubuntu 24.04 LTS and Ubuntu 26.04 LTS (22.04 works too).
#
# FFmpeg is the official FFmpeg 9.1 release (LGPL build - no --enable-nonfree and
# no libnpp, which FFmpeg removed).  The release tarball is verified against its
# SHA-256 before it is used.
#
# NVENC: FFmpeg loads the NVIDIA driver libraries at run time through
# nv-codec-headers, so no CUDA toolkit is needed to build or to run.
# nv-codec-headers n12.0.16.1 needs NVIDIA driver 520.56.06 or newer.  With a
# newer driver you can pick a newer header release, for example:
#     NVCODEC_VERSION=n13.0.19.0 ./setuptranscode.sh   (needs driver 570 or newer)
#
# Options (environment variables):
#     FORCE_GPU=1     build the NVENC version even if no NVIDIA card is found
#     FORCE_GPU=0     build the software (x264/x265) version
#     JOBS=N          parallel build jobs (default: number of cpus)

set -u

FFMPEG_VERSION="9.1"
FFMPEG_TARBALL="ffmpeg-${FFMPEG_VERSION}.tar.xz"
FFMPEG_URL="https://ffmpeg.org/releases/${FFMPEG_TARBALL}"
FFMPEG_SHA256="1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433"
NVCODEC_VERSION="${NVCODEC_VERSION:-n12.0.16.1}"
NVCODEC_URL="https://git.videolan.org/git/ffmpeg/nv-codec-headers.git"
X265_URL="https://download.videolan.org/pub/videolan/x265/x265_3.0.tar.gz"
JOBS="${JOBS:-$(nproc)}"
TOPDIR="$(pwd)"

fail() {
    echo "ERROR: $*"
    exit 1
}

if [ ! -f "MakefileTranscode" ]; then
    fail "please run this script from the fillet project directory"
fi

if [ -r /etc/os-release ]; then
    . /etc/os-release
    echo "STATUS: build host is ${PRETTY_NAME:-unknown}"
    case "${VERSION_ID:-}" in
        24.04|26.04|22.04) ;;
        *) echo "WARNING: this script is tested on Ubuntu 24.04 and 26.04 - continuing anyway" ;;
    esac
fi

sudo apt-get update || fail "apt-get update failed"
sudo apt-get upgrade -y
# nasm comes from the distribution now (2.16+ on 24.04 - the old 2.14 source build
# can not assemble current FFmpeg) and yasm is no longer needed
sudo apt-get install -y build-essential git cmake pkg-config autoconf automake \
     libtool libtool-bin zlib1g-dev nasm libnuma-dev libssl-dev wget xz-utils \
     ca-certificates pciutils gdb || fail "unable to install the build packages"

if [ -n "${FORCE_GPU:-}" ]; then
    if [ "${FORCE_GPU}" = "1" ]; then
        nvidiacheck="forced"
    else
        nvidiacheck=""
    fi
else
    nvidiacheck=$(lspci -nn 2>/dev/null | grep -Ei '3d|display|vga' | grep 'NVIDIA')
fi

#----------------------------------------------------------------------------------------------------------------------------------------------

echo "STATUS: Installing nv-codec-headers ${NVCODEC_VERSION} (local copy, used only to build FFmpeg)"
NVPREFIX="${TOPDIR}/nvcodec-install"
if [ -n "$nvidiacheck" ]; then
    rm -rf nv-codec-headers
    git clone --depth 1 --branch "${NVCODEC_VERSION}" "${NVCODEC_URL}" nv-codec-headers || fail "unable to download nv-codec-headers ${NVCODEC_VERSION}"
    make -C nv-codec-headers install PREFIX="${NVPREFIX}" || fail "unable to install nv-codec-headers"
    export PKG_CONFIG_PATH="${NVPREFIX}/lib/pkgconfig${PKG_CONFIG_PATH:+:${PKG_CONFIG_PATH}}"
fi

#----------------------------------------------------------------------------------------------------------------------------------------------

echo "STATUS: Installing FFmpeg ${FFMPEG_VERSION}"
if [ ! -f "${FFMPEG_TARBALL}" ]; then
    wget -O "${FFMPEG_TARBALL}.part" "${FFMPEG_URL}" || fail "unable to download ${FFMPEG_URL} - check network connection"
    mv "${FFMPEG_TARBALL}.part" "${FFMPEG_TARBALL}"
fi
echo "${FFMPEG_SHA256}  ${FFMPEG_TARBALL}" | sha256sum -c - || fail "${FFMPEG_TARBALL} does not match the expected SHA-256 - delete it and try again"

if [ -d cbffmpeg ]; then
    # the old cannonbeach FFmpeg fork (or a previous build) - keep it out of the way
    backup="cbffmpeg.old.$(date +%Y%m%d%H%M%S)"
    echo "STATUS: moving the existing ./cbffmpeg to ./${backup}"
    mv cbffmpeg "${backup}" || fail "unable to move ./cbffmpeg"
fi
mkdir cbffmpeg
tar -xJf "${FFMPEG_TARBALL}" -C cbffmpeg --strip-components=1 || fail "unable to extract ${FFMPEG_TARBALL}"

FFMPEG_CONFIG="--enable-static --disable-shared --disable-autodetect --enable-pthreads --enable-zlib \
               --disable-avdevice --disable-ffplay --disable-doc --disable-iconv \
               --disable-v4l2-m2m --disable-vaapi --disable-vdpau"
pushd cbffmpeg > /dev/null
if [ -z "$nvidiacheck" ]; then
    echo "STATUS: No NVIDIA hardware found - configuring FFmpeg without NVENC"
    ./configure ${FFMPEG_CONFIG} || fail "FFmpeg configure failed - see cbffmpeg/ffbuild/config.log"
else
    echo "STATUS: NVIDIA hardware found (${nvidiacheck}) - configuring FFmpeg with NVENC"
    ./configure ${FFMPEG_CONFIG} --enable-ffnvcodec --enable-nvenc --enable-cuvid --enable-cuda || fail "FFmpeg configure failed - see cbffmpeg/ffbuild/config.log"
fi
make -j"${JOBS}" || fail "FFmpeg did not compile"
for lib in libavfilter/libavfilter.a libavformat/libavformat.a libswscale/libswscale.a \
           libavcodec/libavcodec.a libswresample/libswresample.a libavutil/libavutil.a; do
    [ -f "$lib" ] || fail "FFmpeg library $lib was not built"
done
if [ -f "ffprobe" ]; then
    echo "SUCCESS: ffprobe was compiled correctly"
else
    fail "ffprobe was not compiled correctly - aborting installation"
fi
# only ffprobe is installed (the web interface uses it to scan sources) - fillet links
# the static libraries from this directory, and installing the FFmpeg libraries and
# headers into /usr would collide with the distribution's FFmpeg packages
sudo install -m 0755 ffprobe /usr/local/bin/ffprobe || fail "unable to install ffprobe"
popd > /dev/null

#----------------------------------------------------------------------------------------------------------------------------------------------

if [ -z "$nvidiacheck" ]; then
    echo "STATUS: Installing x264 from cannonbeach fork"
    if [ ! -d cbx264 ]; then
        git clone https://github.com/cannonbeach/x264.git ./cbx264 || fail "unable to download x264"
    fi
    pushd cbx264 > /dev/null
    ./configure --enable-static --disable-shared --disable-avs --disable-swscale --disable-lavf --disable-ffms --disable-gpac --disable-lsmash || fail "x264 configure failed"
    make -j"${JOBS}"
    [ -f "libx264.a" ] || fail "libx264.a was not compiled correctly - aborting installation"
    echo "SUCCESS: libx264.a was compiled correctly"
    popd > /dev/null
else
    echo "STATUS: Skipping x264 installation since GPU will be used"
fi

#----------------------------------------------------------------------------------------------------------------------------------------------

echo "STATUS: Installing fdk-aac from cannonbeach fork"
if [ ! -d cbfdkaac ]; then
    git clone https://github.com/cannonbeach/fdk-aac.git ./cbfdkaac || fail "unable to download fdk-aac"
fi
pushd cbfdkaac > /dev/null
./autogen.sh
[ -f "configure" ] || fail "fdk-aac configure script was not generated - aborting installation"
./configure --prefix=/usr --enable-static --with-pic || fail "fdk-aac configure failed"
make -j"${JOBS}"
[ -f "./.libs/libfdk-aac.a" ] || fail "libfdk-aac.a was not compiled correctly - aborting installation"
echo "SUCCESS: libfdk-aac.a was compiled correctly"
popd > /dev/null

#----------------------------------------------------------------------------------------------------------------------------------------------

echo "STATUS: Installing libcurl from cannonbeach fork"
if [ ! -d cblibcurl ]; then
    git clone https://github.com/cannonbeach/curl.git ./cblibcurl || fail "unable to download curl"
fi
pushd cblibcurl > /dev/null
./buildconf
[ -f "configure" ] || fail "curl configure script not generated - aborting installation"
echo "STATUS: Configuring curl for compilation"
./configure --prefix=/usr --enable-static --enable-pthreads --without-ssl --without-librtmp --without-libidn2 --without-nghttp2 --without-libpsl || fail "curl configure failed"
make -j"${JOBS}"
[ -f "./lib/.libs/libcurl.a" ] || fail "libcurl.a was not compiled correctly - aborting installation"
echo "SUCCESS: libcurl.a was compiled correctly"
popd > /dev/null

#----------------------------------------------------------------------------------------------------------------------------------------------

if [ -z "$nvidiacheck" ]; then
    echo "STATUS: Installing x265 3.0 (static library)"
    if [ ! -f x265_3.0.tar.gz ]; then
        wget "${X265_URL}" || fail "unable to download ${X265_URL}"
    fi
    tar xzf x265_3.0.tar.gz
    # x265 3.0 asks for OLD behaviour of two pre-3.5 policies, which CMake 4.x (Ubuntu
    # 26.04) refuses - neither one changes the build on linux
    sed -i 's/cmake_policy(SET CMP0025 OLD)/cmake_policy(SET CMP0025 NEW)/; s/cmake_policy(SET CMP0054 OLD)/cmake_policy(SET CMP0054 NEW)/' x265_3.0/source/CMakeLists.txt
    pushd x265_3.0/build/linux > /dev/null
    # non-interactive replacement for make-Makefiles.bash (which opens ccmake)
    cmake -G "Unix Makefiles" -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DENABLE_SHARED=OFF -DENABLE_CLI=OFF ../../source || fail "x265 cmake failed"
    make -j"${JOBS}"
    [ -f "libx265.a" ] || fail "libx265.a was not compiled correctly - aborting installation"
    echo "SUCCESS: libx265.a was compiled correctly"
    popd > /dev/null
else
    echo "STATUS: Skipping x265 installation since GPU will be used"
fi

#----------------------------------------------------------------------------------------------------------------------------------------------

if [ -z "$nvidiacheck" ]; then
    echo "STATUS: build the software encoder version with: make -f MakefileTranscode ENABLE_GPU="
else
    echo "STATUS: build the NVENC version with: make -f MakefileTranscode"
fi
echo "Done!"
