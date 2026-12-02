/**
 * First-boot setup for both servers: Docker, and an sshd that tolerates the
 * many parallel connections Docker-over-SSH opens during a deploy.
 *
 * Changing this text rebuilds the servers, because user data only runs once.
 */
export const cloudInit = (role: "app" | "media"): string =>
  [
    "#cloud-config",
    "write_files:",
    "  - path: /etc/ssh/sshd_config.d/60-deploy.conf",
    "    content: |",
    "      MaxStartups 100:30:200",
    "      MaxSessions 100",
    "      PasswordAuthentication no",
    ...(role === "media"
      ? [
          // LiveKit asks for larger UDP buffers than the kernel default.
          "  - path: /etc/sysctl.d/60-livekit.conf",
          "    content: |",
          "      net.core.rmem_max=5000000",
          "      net.core.wmem_max=5000000",
        ]
      : []),
    "runcmd:",
    "  - systemctl restart ssh",
    "  - sysctl --system",
    "  - curl -fsSL https://get.docker.com | sh",
    "",
  ].join("\n");

/**
 * Builds the media server's machine image (`DigitalOcean.MachineImage`):
 * everything `cloudInit("media")` does, plus the container images already
 * downloaded, and then the server powers itself off so it can be snapshotted.
 *
 * A game night then starts from the snapshot: nothing is installed and
 * nothing large is downloaded, and the start no longer depends on package
 * servers or Docker Hub being reachable.
 */
export const mediaImageCloudInit = (images: ReadonlyArray<string>): string =>
  [
    cloudInit("media").trimEnd(),
    ...images.map((image) => `  - docker pull ${image}`),
    // Each server made from the snapshot must get an identity of its own.
    "  - truncate -s 0 /etc/machine-id",
    "  - rm -f /var/lib/dbus/machine-id",
    "power_state:",
    "  mode: poweroff",
    "  timeout: 1800",
    "  condition: true",
    "",
  ].join("\n");

/**
 * First-boot setup for a media server made from the machine image. All the
 * work is already in the image; cloud-init itself still gives the new server
 * its own SSH host keys.
 */
export const fromImageCloudInit = (): string => ["#cloud-config", "runcmd:", "  - sysctl --system", ""].join("\n");
