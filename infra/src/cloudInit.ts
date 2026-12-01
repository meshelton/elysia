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
