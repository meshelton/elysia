# Source this to load the spike's secrets into the shell without printing them:
#   source infra/scripts/spike-env.sh
# They are read from the deployed API service, so the stack must be up.
_env=$(docker --context sc2-spike-app service inspect sc2-spike-api \
  --format '{{range .Spec.TaskTemplate.ContainerSpec.Env}}{{println .}}{{end}}')
_get() { printf '%s\n' "$_env" | grep "^$1=" | head -1 | cut -d= -f2-; }
export SPIKE_KEY=$(_get SPIKE_ACCESS_KEY)
export LIVEKIT_API_KEY=$(_get LIVEKIT_API_KEY)
export LIVEKIT_API_SECRET=$(_get LIVEKIT_API_SECRET)
export RECORDINGS_BUCKET=$(_get RECORDINGS_BUCKET)
export RECORDINGS_ENDPOINT=$(_get RECORDINGS_ENDPOINT)
export AWS_ACCESS_KEY_ID=$(_get RECORDINGS_ACCESS_KEY)
export AWS_SECRET_ACCESS_KEY=$(_get RECORDINGS_SECRET_KEY)
export API_URL=https://clips.elysia.game
export LIVEKIT_URL=wss://live.elysia.game
unset _env
