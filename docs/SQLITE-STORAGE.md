# SQLite storage in Docker

SQLite in the combined Docker image requires an explicitly configured persistent directory for its database. Keep the default `/config` on a Docker-managed named volume or a local directory bind mount. Preserve that same source across upgrades and replacements. If you set a custom SQLite path, mount its whole parent directory so the database, journals and coordination files stay together. Persist `/config` for settings, installation secrets and backups even when the database has a separate path.

For Compose, declare a named volume explicitly:

```yaml
services:
  arr-dashboard:
    image: khak1s/arr-dashboard:<version>
    volumes:
      - arr-dashboard-config:/config
volumes:
  arr-dashboard-config:
```

Alternatively, set a local bind directory as the source for `/config`, as shown in the [Docker setup](../README.md#quick-start). Keep the directory and its effective ownership compatible with the application's runtime UID and GID. When using a direct non-root process, use its effective UID and GID. If the image starts as root and drops privileges, set `PUID` and `PGID` as documented. Account for user-namespace mapping when configuring host-side ownership.

The startup check uses the database's resolved location and Linux mount information. The database needs a directory mount on eligible writable local storage such as ext4, XFS, Btrfs or local ZFS. The container check cannot determine whether a Docker volume is named or whether it will be retained. The operator must configure and retain the mount. A file-only mount, tmpfs or the container root filesystem is unsuitable. A NAS-local dataset must also provide effective ownership, native locks and stable identity. Passing the check alone does not establish NAS compatibility. Native SQLite and Docker PostgreSQL keep their existing storage policies.

## Unraid pool paths

Unraid user-share paths under `/mnt/user` are exposed through FUSE (`fuse.shfs`). The Docker SQLite mount check excludes that filesystem layer even when a local pool backs it. A rejection at the `database-file` phase can report `sqlite-mount-required`. In [one v2.25.1 report](https://github.com/Kha-kis/arr-dashboard/issues/913#issuecomment-7165409411), the same image started on a direct local pool path.

For a fresh install, choose an eligible direct pool directory and verify its effective permissions. For existing data, keep the original container, database, sidecars, coordination files, configuration, secrets and backups available. Moving a bound database to a different mount can invalidate its storage identity. Follow the verified backup and Restore route below when the mount needs to change. See the [Unraid deployment guide](https://github.com/Kha-kis/arr-dashboard/wiki/Unraid-Deployment).

## Before updating an existing Docker installation

This is a breaking deployment requirement for Docker SQLite installations
that previously started with their database in the writable layer. Prepare the
transition while the old container is still available. Pause automatic container updates and pin the current image before using an update policy that follows `latest`, `2`, or `2.25`. [v2.25.0 startup advisory](https://github.com/Kha-kis/arr-dashboard/releases/tag/v2.25.0#sqlite-startup-advisory)

1. Confirm the old container's configured database provider and container-side path, and use `docker inspect --format '{{json .Mounts}}' <container>` locally to check where that path resolves. The default SQLite path is `/config/prod.db`. A custom path or symlink may resolve elsewhere. Keep the old deployment definition and container/image identity private. If there is a suitable existing mount, preserve and reuse it unchanged. A new identity error still requires review.
2. If the database is in the writable layer, preserve the original container, configuration, secrets and any existing backups before pulling and recreating the service. This includes stopping automated replacement until the transition is complete. Mounting a volume over the old path hides the original files. Removing the original container can remove its writable layer.
3. If the original instance is healthy, create an encrypted backup using the application. Keep its password and current environment-managed secrets in secure custody. Record its timestamp and validate it against the [backup coverage and restore contract](BACKUPS.md). Backups carry durable configuration and authentication, encrypted values and specified safety records. A logical restore ends sessions and may omit caches, leases or bounded history. Preserve filesystem backups, deployment settings and secrets separately.
4. Initialize a separate destination with a newly configured empty persistent directory and its own storage binding. Keep this destination isolated from upstream services and away from users during verification. Keep the destination's own active secrets synchronized. The verified backup supplies the source key material for the supported Restore to re-encrypt portable credentials with the destination key. Verify the committed outcome, sign in again, and confirm that the expected configuration, credentials and protected records are present. Keep the source and backup intact until acceptance. Move service traffic only after the old actor is stopped and the destination has been accepted.
5. If the original cannot start, an applicable verified backup can support the same procedure as of the backup's timestamp. Without one, preserve the original and seek operator-reviewed recovery. There is no verified general offline rebind procedure. Keep existing journals and coordination files intact.

A copied protocol-v1 database and its sidecars carry the original physical binding. Copying them into a fresh mount cannot establish that binding's continuity. Startup may also refuse after an identity change on a previously working mount. Keep the original storage and backups so those cases can be investigated without losing the only source.

## Local storage continuity

Use one authoritative Arr Dashboard installation and one persistent storage domain. The operator controls that storage, and the runtime verifies exclusive SQLite ownership and Restore operation locks before granting authority. Keep backup and recovery destinations isolated from production providers until the source is stopped and the restored destination is verified.

The proposed ZFS binding (v2) records filesystem lineage and a kernel file handle for each of five protected objects. It checks the database, its parent directory, the coordination directory, and both coordination databases. A ZFS device number can change across a remount, export/import, or reboot. Continuity requires matching native witnesses and the normal ownership checks. Other eligible filesystems except Btrfs keep their device and inode binding (v1).

A complete storage-domain copy or in-place snapshot rollback can carry the same local identity. Treat known copies, migrations, and rollbacks as explicit recovery and keep independent clones away from the same production providers. Local witnesses establish the identity accepted by the running installation. They cannot certify historical provenance or fence another storage domain. Ordinary local installations do not require an external service.

### Btrfs continuity

The proposed Btrfs binding (v3) uses the full filesystem UUID, subvolume ID and five distinct, typed kernel file handles. During startup and runtime checks, the current paths, descriptors, device and mount must agree. The device number and mount ID may change between starts if all durable identities still match. Missing or ambiguous evidence, a different subvolume or a replaced coordination file causes refusal. A separate filesystem can reuse every handle and still have a different UUID.

New Btrfs installations require these native checks. If the installation already has a v1 binding, startup can upgrade it only when the existing device and inode pairs still match and the Restore journal is valid. Startup holds both SQLite coordination locks and commits the new binding and startup journal together. Versions that cannot read v3 will refuse it. Keep a verified encrypted backup before upgrading. Packaged startup and remount checks passed on disposable Linux AMD64 Btrfs storage. Qualification on Unraid, Synology DSM and TrueNAS remains pending.

If startup already refused the v1 binding, leave the original stopped. Preserve the entire installation, including journals, coordination files, configuration, secrets and backups. Do not edit the binding or replace coordination files. The procedure above can restore a suitable verified backup to a separately enrolled destination. It cannot recover later changes absent from that backup.

### ZFS qualification

The successor binding described here is proposed. The current qualification
used native AMD64 and ARM64 hosts with rootful Docker daemons. The application
ran as a non-root user with all container capabilities dropped. The documented
`--user` container setting controls process identity. A rootless Docker daemon
is a separate configuration.

- On AMD64, qualification observed actual ZFS device-number changes in the
  tested remount, export/import, and clean reboot scenarios. Process
  interruption was also exercised separately.
- On ARM64, ZFS export/import and container recreation succeeded with the
  device number unchanged. XFS and Btrfs startup and recreation controls also
  passed. Device-changing remount and native reboot on ARM64 remain unverified.
- A genuinely rootless Docker daemon and durability under physical power loss
  remain unverified. These qualifications describe the evidence for the ZFS
  change. The existing non-root process options and mount policy still apply.

Keep ZFS synchronous writes enabled, retain the SQLite journals and
coordination files, and maintain verified encrypted backups. Leave the source
deployment stopped and intact if startup cannot establish the required
witness or exclusive ownership. Use the separately enrolled, verified Backup
and Restore route above when the original binding cannot be verified. The
mount check and these results cannot establish compatibility with every NAS
or every host configuration.

### Upgrading an existing ZFS binding

Upgrade a healthy installation while its existing protocol-v1 binding still validates. Keep the original deployment and a verified encrypted backup. The launcher verifies the existing binding, journal, and native locks before committing the successor and startup journal together. A binding mismatch or unavailable native witness leaves startup refused. An already-refused v1 binding is ineligible for automatic migration. Older versions refuse a successor binding.

For an already-affected installation, preserve the stopped database, journals, coordination files, configuration, secrets, and backups. Use the verified pre-event Backup and Restore procedure above to an independently enrolled destination when available. Without that evidence, keep the source intact for operator-reviewed recovery. A matching inode or filesystem copy does not authorize rebinding.
