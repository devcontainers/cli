#  Copyright (c) Microsoft Corporation. All rights reserved.
#  Licensed under the MIT License. See License.txt in the project root for license information.
ARG BASE_IMAGE=placeholder
FROM $BASE_IMAGE

# The image may have no root entry in /etc/passwd.
USER 0

ARG REMOTE_USER
ARG NEW_UID
ARG NEW_GID
SHELL ["/bin/sh", "-c"]
# Match the account literally and edit its line without using the name as a regular expression.
RUN line=0; OLD_UID=; \
	while IFS=: read -r name _ uid gid _ home _ || [ -n "$name" ]; do \
		line=$((line + 1)); \
		if [ "$name" = "$REMOTE_USER" ]; then \
			OLD_UID="$uid"; OLD_GID="$gid"; HOME_FOLDER="$home"; \
			break; \
		fi; \
	done < /etc/passwd; \
	EXISTING_USER=$(sed -n "s/^\([^:]*\):[^:]*:${NEW_UID}:.*/\1/p" /etc/passwd); \
	EXISTING_GROUP=$(sed -n "s/^\([^:]*\):[^:]*:${NEW_GID}:.*/\1/p" /etc/group); \
	if [ -z "$OLD_UID" ]; then \
		echo "Remote user not found in /etc/passwd ($REMOTE_USER)."; \
	elif [ "$OLD_UID" = "$NEW_UID" -a "$OLD_GID" = "$NEW_GID" ]; then \
		echo "UIDs and GIDs are the same ($NEW_UID:$NEW_GID)."; \
	elif [ "$NEW_UID" -eq 0 ]; then \
		echo "Skipping UID update to 0 for $REMOTE_USER."; \
	elif [ "$OLD_UID" != "$NEW_UID" -a -n "$EXISTING_USER" ]; then \
		echo "User with UID exists ($EXISTING_USER=$NEW_UID)."; \
	else \
		if [ "$OLD_GID" != "$NEW_GID" -a -n "$EXISTING_GROUP" ]; then \
			echo "Group with GID exists ($EXISTING_GROUP=$NEW_GID)."; \
			NEW_GID="$OLD_GID"; \
		fi; \
		echo "Updating UID:GID from $OLD_UID:$OLD_GID to $NEW_UID:$NEW_GID."; \
		sed -i -e "${line}s/^\([^:]*:[^:]*:\)[^:]*:[^:]*/\1${NEW_UID}:${NEW_GID}/" /etc/passwd; \
		if [ "$OLD_GID" != "$NEW_GID" ]; then \
			sed -i -e "s/^\([^:]*:[^:]*:\)${OLD_GID}:/\1${NEW_GID}:/" /etc/group; \
		fi; \
		chown -R "$NEW_UID:$NEW_GID" "$HOME_FOLDER"; \
	fi;

ARG IMAGE_USER
USER $IMAGE_USER
