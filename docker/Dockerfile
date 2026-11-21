# Build and test image for the Phase 0 fork spike. Ubuntu 24.04 ships GCC 13.3,
# which meets Node 26's minimum (GCC >= 13.2).
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      g++ make python3 python3-pip xz-utils ca-certificates curl git \
      gdb procps strace time patch rsync cmake clang-20 lld-20 libclang-rt-20-dev llvm-20 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /work
