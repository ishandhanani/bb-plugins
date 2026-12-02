set -eu
# Fails (non-zero) when origin/main has no Dream-Through marker from the last 5 hours,
# i.e. the 03:00 dream crashed, hung, or could not push.
git -C /home/ubuntu/memory fetch -q origin main
t=$(git -C /home/ubuntu/memory log -1 --format=%ct --grep='^Dream-Through:' origin/main)
age=$(( $(date +%s) - ${t:-0} ))
if [ "$age" -gt 18000 ]; then
  echo "memory dream FAILED: newest Dream-Through on origin/main is $((age / 3600))h old"
  exit 1
fi
echo "memory dream OK: Dream-Through pushed $((age / 60)) min ago"
