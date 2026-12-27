# Multistage docker build, requires docker 17.05

# builder stage
FROM ubuntu:20.04 as builder

RUN set -ex && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get --no-install-recommends --yes install \
        automake \
        autotools-dev \
        bsdmainutils \
        build-essential \
        ca-certificates \
        ccache \
        cmake \
        curl \
        git \
        libtool \
        pkg-config \
        gperf

WORKDIR /src
COPY . .

ARG NPROC
RUN set -ex && \
    git submodule init && git submodule update && \
    rm -rf build && \
    if [ -z "$NPROC" ] ; \
    then make -j$(nproc) depends target=x86_64-linux-gnu ; \
    else make -j$NPROC depends target=x86_64-linux-gnu ; \
    fi

# runtime stage
FROM ubuntu:20.04

RUN set -ex && \
    apt-get update && \
    apt-get --no-install-recommends --yes install ca-certificates && \
    apt-get clean && \
    rm -rf /var/lib/apt
COPY --from=builder /src/build/x86_64-linux-gnu/release/bin /usr/local/bin/

# Bicycle development runtime
RUN adduser --system --group --disabled-password --home /home/bicycle bicycle && \
    mkdir -p /wallet /home/bicycle/.bicycle && \
    chown -R bicycle:bicycle /home/bicycle/.bicycle /wallet

VOLUME /home/bicycle/.bicycle
VOLUME /wallet

USER bicycle
ENTRYPOINT ["bicycled"]
CMD ["--regtest", "--offline", "--keep-fakechain", "--fixed-difficulty=1", "--disable-dns-checkpoints", "--check-updates=disabled", "--no-zmq", "--rpc-bind-ip=127.0.0.1", "--non-interactive"]
