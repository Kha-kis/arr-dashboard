/* Independent kernel capability check for disposable native witness tests. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int fd = open(argv[1], O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        perror("open fixture");
        return 2;
    }
    struct file_handle *handle = calloc(1, sizeof(*handle) + 128);
    if (handle == NULL) {
        close(fd);
        return 2;
    }
    handle->handle_bytes = 128;
    int mount_id = 0;
    int result = name_to_handle_at(fd, "", handle, &mount_id, AT_EMPTY_PATH);
    int error = errno;
    free(handle);
    close(fd);
    if (result == 0) return 0;
    if (error == EOPNOTSUPP || error == ENOSYS) return 77;
    errno = error;
    perror("read fixture handle");
    return 2;
}
