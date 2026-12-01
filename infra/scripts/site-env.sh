# Source this to load the deployed site's settings into the shell without
# printing them:
#   source infra/scripts/site-env.sh
# They are read from the deployed API service, so the stack must be up.
_env=$(docker --context sc2-spike-app service inspect sc2-spike-api \
  --format '{{range .Spec.TaskTemplate.ContainerSpec.Env}}{{println .}}{{end}}')
_get() { printf '%s\n' "$_env" | grep "^$1=" | head -1 | cut -d= -f2-; }
export SITE_URL=$(_get BASE_URL)
export ADMIN_EMAIL=$(_get BOOTSTRAP_ADMIN_EMAIL)
export ADMIN_PASSWORD=$(_get BOOTSTRAP_ADMIN_PASSWORD)
export RECORDINGS_BUCKET=$(_get S3_BUCKET)
export RECORDINGS_ENDPOINT=$(_get S3_ENDPOINT)
export AWS_ACCESS_KEY_ID=$(_get S3_ACCESS_KEY)
export AWS_SECRET_ACCESS_KEY=$(_get S3_SECRET_KEY)
unset _env
