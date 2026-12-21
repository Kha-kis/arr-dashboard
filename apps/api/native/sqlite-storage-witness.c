#define _GNU_SOURCE
#include <node_api.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <unistd.h>

#define WITNESS_ERROR "Storage identity evidence is unavailable."
#define HANDLE_MAX 128
#define BTRFS_MAGIC 0x9123683eU

// Linux UAPI linux/btrfs.h. The musl build does not require kernel headers.
// Keep the full ioctl payload sizes, including unused fields, and zero all inputs.
struct arr_fs_info {
	uint64_t max_id, num_devices;
	unsigned char fsid[16];
	unsigned char unused[992];
};
struct arr_subvol_info {
	uint64_t treeid;
	unsigned char unused[496];
};
#define ARR_FS_INFO _IOR(0x94, 31, struct arr_fs_info)
#define ARR_SUBVOL_INFO _IOR(0x94, 60, struct arr_subvol_info)

struct witness_handle {
	struct file_handle header;
	unsigned char storage[HANDLE_MAX];
};

// An O_PATH pin cannot issue ioctls. Only open "." on an already pinned
// directory. Opening and closing a SQLite file here could drop POSIX locks.
static int btrfs_directory_identity(int pin, const struct stat *st, int mount_id,
		const struct witness_handle *expected, char identity[50]) {
	if (!S_ISDIR(st->st_mode)) return 0;
	int directory = openat(pin, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
	if (directory < 0) return 0;
	struct stat current;
	int mount = 0;
	struct witness_handle check = {0};
	check.header.handle_bytes = HANDLE_MAX;
	struct arr_fs_info fs = {0};
	struct arr_subvol_info subvol = {0};
	int valid =
		fstat(directory, &current) == 0 && S_ISDIR(current.st_mode) &&
		current.st_dev == st->st_dev && current.st_ino == st->st_ino &&
		name_to_handle_at(directory, "", &check.header, &mount, AT_EMPTY_PATH) == 0 &&
		mount == mount_id && check.header.handle_type == expected->header.handle_type &&
		check.header.handle_bytes == expected->header.handle_bytes &&
		memcmp(check.storage, expected->storage, expected->header.handle_bytes) == 0 &&
		ioctl(directory, ARR_FS_INFO, &fs) == 0 &&
		// Some kernels return 1 after copying a valid subvolume result.
		// If no copy occurred, the zero-initialized tree ID still fails below.
		ioctl(directory, ARR_SUBVOL_INFO, &subvol) >= 0;
	if (close(directory) != 0 || !valid || subvol.treeid == 0 ||
		memcmp(fs.fsid, (unsigned char[16]){0}, sizeof(fs.fsid)) == 0)
		return 0;
	for (size_t i = 0; i < sizeof(fs.fsid); i++) {
		if (snprintf(identity + 2 * i, 3, "%02x", (unsigned)fs.fsid[i]) != 2) return 0;
	}
	return snprintf(identity + 32, 18, ":%016" PRIx64, subvol.treeid) == 17;
}

static void reject(napi_env env) {
	napi_throw_error(env, NULL, WITNESS_ERROR);
}

static int canonical_absolute_path(const char *path, size_t length) {
	if (length == 1 && path[0] == '/') return 1;
	if (length < 2 || path[0] != '/' || path[length - 1] == '/' || length >= PATH_MAX ||
		memchr(path, '\0', length) != NULL)
		return 0;
	for (size_t i = 1; i < length; i++) {
		unsigned char c = (unsigned char)path[i];
		if (c < 0x20 || c == 0x7f || (c == '/' && path[i - 1] == '/')) return 0;
	}
	size_t start = 1;
	for (size_t i = 1; i <= length; i++) {
		if (i != length && path[i] != '/') continue;
		size_t segment_length = i - start;
		if (
			segment_length == 0 || (segment_length == 1 && path[start] == '.') ||
			(segment_length == 2 && path[start] == '.' && path[start + 1] == '.')
		)
			return 0;
		start = i + 1;
	}
	return 1;
}

static napi_value inspect(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	size_t path_length = 0;
	napi_value argv[1];
	napi_value result = NULL;
	napi_value value;
	napi_valuetype input_type;
	char path[PATH_MAX];
	char resolved[PATH_MAX];
	char proc_fd[64];
	int fd = -1;
	int mount_id = 0;
	struct stat st;
	struct statfs fs;

	if (
		napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1 ||
		napi_typeof(env, argv[0], &input_type) != napi_ok || input_type != napi_string ||
		napi_get_value_string_utf8(env, argv[0], NULL, 0, &path_length) != napi_ok ||
		path_length >= sizeof(path) || path_length == 0 ||
		napi_get_value_string_utf8(env, argv[0], path, path_length + 1, &path_length) != napi_ok ||
		!canonical_absolute_path(path, path_length)
	) {
		reject(env);
		return NULL;
	}
	path[path_length] = '\0';

	// O_PATH pins metadata only. It performs no ordinary SQLite-object I/O or
	// locking. O_NOFOLLOW pins a final symlink itself, which fstat rejects.
	fd = open(path, O_PATH | O_NOFOLLOW | O_CLOEXEC);
	if (
		fd < 0 || fstat(fd, &st) != 0 || (!S_ISREG(st.st_mode) && !S_ISDIR(st.st_mode)) ||
		fstatfs(fd, &fs) != 0
	)
		goto unavailable;

	// Verify exact canonical spelling against the already-pinned descriptor.
	// All durable and runtime witnesses below come from this descriptor.
	int proc_length = snprintf(proc_fd, sizeof(proc_fd), "/proc/self/fd/%d", fd);
	if (proc_length <= 0 || (size_t)proc_length >= sizeof(proc_fd)) goto unavailable;
	ssize_t resolved_length = readlink(proc_fd, resolved, sizeof(resolved) - 1);
	if (resolved_length <= 0 || (size_t)resolved_length >= sizeof(resolved) - 1)
		goto unavailable;
	resolved[resolved_length] = '\0';
	if ((size_t)resolved_length != path_length || memcmp(resolved, path, path_length) != 0)
		goto unavailable;

	struct witness_handle handle_buffer = {0};
	handle_buffer.header.handle_bytes = HANDLE_MAX;
	if (
		name_to_handle_at(fd, "", &handle_buffer.header, &mount_id, AT_EMPTY_PATH) != 0 ||
		handle_buffer.header.handle_type <= 0 || handle_buffer.header.handle_bytes == 0 ||
		handle_buffer.header.handle_bytes > HANDLE_MAX ||
		mount_id <= 0
	)
		goto unavailable;

	uint32_t fsid_a = (uint32_t)fs.f_fsid.__val[0];
	uint32_t fsid_b = (uint32_t)fs.f_fsid.__val[1];
	if (fsid_a == 0 && fsid_b == 0) goto unavailable;
	char lineage[17];
	if (snprintf(lineage, sizeof(lineage), "%08" PRIx32 "%08" PRIx32, fsid_a, fsid_b) != 16)
		goto unavailable;

	char type_text[32];
	int type_length = snprintf(type_text, sizeof(type_text), "%u:", (unsigned int)handle_buffer.header.handle_type);
	if (type_length <= 0 || (size_t)type_length >= sizeof(type_text)) goto unavailable;
	size_t encoded_length = (size_t)type_length + (size_t)handle_buffer.header.handle_bytes * 2;
	char *encoded = malloc(encoded_length + 1);
	if (encoded == NULL) goto unavailable;
	memcpy(encoded, type_text, (size_t)type_length);
	static const char hex[] = "0123456789abcdef";
	for (unsigned int i = 0; i < handle_buffer.header.handle_bytes; i++) {
		encoded[type_length + i * 2] = hex[handle_buffer.storage[i] >> 4];
		encoded[type_length + i * 2 + 1] = hex[handle_buffer.storage[i] & 0x0f];
	}
	encoded[encoded_length] = '\0';

	if (
		napi_create_object(env, &result) != napi_ok ||
		napi_create_bigint_uint64(env, (uint64_t)fs.f_type, &value) != napi_ok ||
		napi_set_named_property(env, result, "filesystemType", value) != napi_ok ||
		napi_create_bigint_uint64(env, (uint64_t)st.st_dev, &value) != napi_ok ||
		napi_set_named_property(env, result, "device", value) != napi_ok ||
		napi_create_bigint_uint64(env, (uint64_t)st.st_ino, &value) != napi_ok ||
		napi_set_named_property(env, result, "inode", value) != napi_ok ||
		napi_create_string_utf8(env, lineage, NAPI_AUTO_LENGTH, &value) != napi_ok ||
		napi_set_named_property(env, result, "lineage", value) != napi_ok ||
		napi_create_string_utf8(env, encoded, encoded_length, &value) != napi_ok ||
		napi_set_named_property(env, result, "handle", value) != napi_ok ||
		napi_create_uint32(env, (uint32_t)mount_id, &value) != napi_ok ||
		napi_set_named_property(env, result, "mountId", value) != napi_ok
	) {
		free(encoded);
		goto unavailable;
	}
	free(encoded);
	if (fs.f_type == BTRFS_MAGIC && S_ISDIR(st.st_mode)) {
		char identity[50];
		if (!btrfs_directory_identity(fd, &st, mount_id, &handle_buffer, identity) ||
			napi_create_string_utf8(env, identity, NAPI_AUTO_LENGTH, &value) != napi_ok ||
			napi_set_named_property(env, result, "btrfsIdentity", value) != napi_ok)
			goto unavailable;
	}
	if (close(fd) != 0) {
		fd = -1;
		goto unavailable;
	}
	return result;

unavailable:
	if (fd >= 0) close(fd);
	reject(env);
	return NULL;
}

static napi_value initialize(napi_env env, napi_value exports) {
	napi_value function;
	if (
		napi_create_function(env, "inspect", NAPI_AUTO_LENGTH, inspect, NULL, &function) != napi_ok ||
		napi_set_named_property(env, exports, "inspect", function) != napi_ok
	)
		return NULL;
	return exports;
}

NAPI_MODULE(sqlite_storage_witness, initialize)
