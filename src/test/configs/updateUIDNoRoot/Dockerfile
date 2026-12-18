FROM alpine:3.22

ENV UID_TEST=ready
RUN addgroup -g 4321 foo && adduser -D -u 1234 -G foo foo && \
    sed -i '/^root:/d' /etc/passwd
