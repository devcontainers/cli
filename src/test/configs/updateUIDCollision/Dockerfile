FROM alpine:3.22

ARG FOO_UID
RUN addgroup -g 4321 foo && adduser -D -u "$FOO_UID" -G foo foo \
	&& addgroup -g 2100 other

ARG LOCAL_UID
RUN getent passwd "$LOCAL_UID" >/dev/null || adduser -D -u "$LOCAL_UID" -G other other
