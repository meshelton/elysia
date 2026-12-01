/**
 * Auto egress: every track published to a room is recorded to the bucket as
 * its own file, with no API call per track.
 */
import { AutoTrackEgress, RoomEgress, S3Upload } from "livekit-server-sdk";

export interface RecordingStore {
  bucket: string;
  /** S3 endpoint, e.g. `https://nyc3.digitaloceanspaces.com`. */
  endpoint: string;
  region: string;
  accessKey: string;
  secret: string;
}

/**
 * Where a track's file goes: `raw/<room>/<participant>/<source>-<track>-<start>.<ext>`.
 * Egress fills in the braces and adds the extension for the track's codec.
 * A reconnect publishes a new track, so each file name is unique.
 */
export const RAW_FILEPATH = "raw/{room_name}/{publisher_identity}/{track_source}-{track_id}-{time}";

/** The `egress` setting for `CreateRoom`. It only takes effect when the room is created. */
export const autoEgress = (store: RecordingStore): RoomEgress =>
  new RoomEgress({
    tracks: new AutoTrackEgress({
      filepath: RAW_FILEPATH,
      output: {
        case: "s3",
        value: new S3Upload({
          accessKey: store.accessKey,
          secret: store.secret,
          region: store.region,
          endpoint: store.endpoint,
          bucket: store.bucket,
          // Spaces is not AWS: the bucket goes in the path, not the host name.
          forcePathStyle: true,
        }),
      },
    }),
  });
