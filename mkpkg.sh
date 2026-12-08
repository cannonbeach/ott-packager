#!/bin/bash

latest=$(git tag -l --merged master --sort='-*authordate' | head -n1)
semver_parts=(${latest//./ })
major=1
minor=${semver_parts[1]}
build=`git log -1 --format="%h"`
version=${major}.$((minor+1)).${build}

rm ./include/filletversion.h
cat > ./include/filletversion.h <<EOF
#if !defined(FILLET_VERSION_H)
#define FILLET_VERSION_H
#define FILLET_VERSION "$version"
#endif
EOF

echo "Current fillet version: ${version}"

# the runtime images must use the same Ubuntu release as this build host (glibc)
UBUNTU_VERSION=$(. /etc/os-release && echo "$VERSION_ID")
if [ -z "$UBUNTU_VERSION" ]; then
    UBUNTU_VERSION=24.04
fi
echo "Building docker images on ubuntu:${UBUNTU_VERSION}"

echo "Building packager fillet"
make -f MakefileRepackage clean
make -f MakefileRepackage
if [ -f fillet_repackage ]
then
    echo "fillet_repackage build completed successfully!"
else
    echo "fillet_repackage did not build! please check that the development environment was properly setup!"
    exit 1
fi

cp fillet_repackage ./docker_repackage
pushd docker_repackage
#sudo docker build -t dockerfillet_repackage .
#sudo docker save -o dockerfillet_repackage.tar dockerfillet_repackage
sudo docker buildx build . --build-arg UBUNTU_VERSION=${UBUNTU_VERSION} -t dockerfillet_repackage --output=type=tar,dest=dockerfillet_repackage.tar
sudo docker buildx build . --build-arg UBUNTU_VERSION=${UBUNTU_VERSION} -t dockerfillet_repackage
popd
sudo cp ./docker_repackage/dockerfillet_repackage.tar .

echo "Building transcoder fillet"
make -f MakefileTranscode clean
# same choice as setuptranscode.sh: NVENC when an NVIDIA card is present (or FORCE_GPU=1),
# otherwise the x264/x265 software encoder version
if [ -n "${FORCE_GPU:-}" ]; then
    gpu_build="${FORCE_GPU}"
elif lspci -nn 2>/dev/null | grep -Ei '3d|display|vga' | grep -q 'NVIDIA'; then
    gpu_build=1
else
    gpu_build=0
fi
if [ "$gpu_build" = "1" ]; then
    echo "Building fillet_transcode with NVENC"
    make -f MakefileTranscode
else
    echo "Building fillet_transcode with x264/x265"
    make -f MakefileTranscode ENABLE_GPU=
fi
if [ -f fillet_transcode ]
then
    echo "fillet_transcode build completed successfully!"
else
    echo "fillet_transcode did not build! please check that the development environment was properly setup!"
    exit 1
fi

cp fillet_transcode ./docker_transcode
pushd docker_transcode
#sudo docker build -t dockerfillet_transcode .
#sudo docker save -o dockerfillet_transcode.tar dockerfillet_transcode
sudo docker buildx build . --build-arg UBUNTU_VERSION=${UBUNTU_VERSION} -t dockerfillet_transcode --output=type=tar,dest=dockerfillet_transcode.tar
sudo docker buildx build . --build-arg UBUNTU_VERSION=${UBUNTU_VERSION} -t dockerfillet_transcode
popd
sudo cp ./docker_transcode/dockerfillet_transcode.tar .

rm -rf build
cp -a distribution build
mkdir -p ./build/var/app
mkdir -p ./build/usr/bin
mkdir -p ./build/dockerimages
cp -a ./webapp/* ./build/var/app
find build -type f -name ".gitignore" -exec rm -rf {} \;
cp fillet_repackage build/usr/bin
cp fillet_transcode build/usr/bin
sudo cp dockerfillet_repackage.tar build/dockerimages
sudo cp dockerfillet_transcode.tar build/dockerimages
sudo chmod 775 build/dockerimages/dockerfillet_repackage.tar
sudo chmod 775 build/dockerimages/dockerfillet_transcode.tar

cd build
echo "Package: fillet" > DEBIAN/control
echo "Version: $((minor+1))" >> DEBIAN/control
echo "Section: base" >> DEBIAN/control
echo "Priority: optional" >> DEBIAN/control
echo "Architecture: amd64" >> DEBIAN/control
echo "Depends:" >> DEBIAN/control
echo "Maintainer: cannonbeachgoonie@gmail.com" >> DEBIAN/control
echo "Description: OTT-packager for DASH and HLS" >> DEBIAN/control
cd ..

deb_name=fillet-${version}.deb
dpkg-deb --build build $deb_name
