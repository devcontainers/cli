FROM docker.io/library/alpine:3.22

RUN addgroup -g 1000 dev && adduser -D -u 1000 -G dev dev && \
    addgroup -g 2100 other && adduser -D -u 2000 -G other other

USER other
CMD ["sh", "-c", "{ grep -E '^(Uid|Gid):' /proc/1/status; if touch /work/app; then echo writable; else echo denied; fi; } > /home/other/ready; exec sleep infinity"]
