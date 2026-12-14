#!/usr/bin/env bash
# Run from the Compose host as a user with Docker and cgroup read permissions.
# Usage: bash scripts/perf-readonly.sh [seconds]   (defaults to 60)
set -euo pipefail
export LC_ALL=C
cd -- "$(dirname -- "$0")/.."
seconds=${1:-60}
[[ $seconds =~ ^[1-9][0-9]{0,4}$ ]] || { echo 'Use 1..99999 seconds' >&2; exit 2; }
[[ -r /proc/vmstat && -r /proc/diskstats ]] || { echo 'Requires a Linux host' >&2; exit 1; }

pg_snapshot() {
  docker compose exec -T postgres sh -c '
    export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=4000 -c lock_timeout=500"
    exec psql -X -qAt -v ON_ERROR_STOP=1 -F " " -U "$POSTGRES_USER" -d "$POSTGRES_DB"
  ' <<'SQL'
BEGIN READ ONLY;
WITH db AS (SELECT * FROM pg_stat_database WHERE datname = current_database())
SELECT 'pg.db.' || key, value, coalesce(extract(epoch FROM stats_reset),0)
FROM db CROSS JOIN LATERAL jsonb_each_text(to_jsonb(db))
WHERE key IN ('xact_commit','xact_rollback','blks_hit','blks_read','temp_files','temp_bytes',
  'deadlocks','blk_read_time','blk_write_time','tup_returned','tup_fetched');
SELECT 'pg.wal.' || key, value, coalesce(extract(epoch FROM stats_reset),0)
FROM pg_stat_wal w CROSS JOIN LATERAL jsonb_each_text(to_jsonb(w))
WHERE key IN ('wal_bytes','wal_fpi','wal_records','wal_buffers_full');
SELECT 'pg.table.' || t.relname || '.' || key, value,
       coalesce(extract(epoch FROM db.stats_reset),0) || '-' || t.relid
FROM pg_stat_user_tables t JOIN pg_statio_user_tables s USING (relid)
CROSS JOIN LATERAL jsonb_each_text(to_jsonb(t) || to_jsonb(s))
CROSS JOIN pg_stat_database db
WHERE db.datname = current_database() AND t.schemaname='public'
AND t.relname IN ('AiTask','AiTaskEvent','AiRequest','AiVideoTask','InspirationShare','Wallet','WalletLedger')
AND key IN ('heap_blks_read','heap_blks_hit','idx_blks_read','idx_blks_hit',
  'toast_blks_read','toast_blks_hit','tidx_blks_read','tidx_blks_hit',
  'seq_scan','seq_tup_read','idx_scan','n_tup_upd','n_tup_hot_upd','n_tup_ins','n_tup_del')
AND value IS NOT NULL;
SELECT 'pg.io.' || replace(backend_type,' ','_') || '.' || key,
       sum(value::numeric), coalesce(extract(epoch FROM max(stats_reset)),0)
FROM pg_stat_io io CROSS JOIN LATERAL jsonb_each_text(to_jsonb(io))
WHERE key IN ('reads','writes','hits','evictions') AND value IS NOT NULL
GROUP BY backend_type, key;
COMMIT;
SQL
}

container_snapshot() {
  local ids id name pid path file
  ids=$(docker ps -q --no-trunc)
  [[ -n "$ids" ]] || return 0
  while read -r id; do
    read -r name pid < <(docker inspect -f '{{.Name}} {{.State.Pid}}' "$id") || continue
    [[ $pid =~ ^[1-9][0-9]*$ && -r /proc/$pid/cgroup ]] || continue
    path=$(awk -F: '$1=="0" && $2=="" {print $3}' "/proc/$pid/cgroup")
    file="/sys/fs/cgroup$path/io.stat"
    if [[ -n $path && $path != / && -r $file ]]; then
      awk -v key="docker.${name#/}.read_bytes" -v generation="$id-$pid" '
        {for(i=2;i<=NF;i++) if($i~/^rbytes=/) sum+=substr($i,8)}
        END {printf "%s %.0f %s\n",key,sum,generation}' "$file"
    else
      path=$(awk -F: '$2 ~ /(^|,)blkio(,|$)/ {print $3}' "/proc/$pid/cgroup")
      file="/sys/fs/cgroup/blkio$path/blkio.throttle.io_service_bytes"
      if [[ -n $path && $path != / && -r $file ]]; then
        awk -v key="docker.${name#/}.read_bytes" -v generation="$id-$pid" '
          $2=="Read" {sum+=$3}
          END {printf "%s %.0f %s\n",key,sum,generation}' "$file"
      else
        echo "No per-container IO counter for $name" >&2
      fi
    fi
  done <<< "$ids"
}

snapshot() {
  local resource
  printf 'host.elapsed_seconds %s\n' "$(awk '{print $1}' /proc/uptime)"
  for resource in cpu memory io; do
    if [[ -r /proc/pressure/$resource ]]; then
      awk -v res="$resource" '{split($NF,a,"=");print "psi." res "." $1 "_us",a[2]}' "/proc/pressure/$resource"
    else
      echo "PSI unavailable for $resource" >&2
    fi
  done
  awk '$1~/^(pgscan|pgsteal|pgmajfault|allocstall|workingset_refault|pswpin|pswpout|oom_kill)/ {print "vm."$1,$2}' /proc/vmstat
  awk '$3 !~ /^(loop|ram)/ {
    d="disk."$3"."; print d"reads",$4; print d"writes",$8; print d"busy_ms",$13;
    printf "%sread_bytes %.0f\n%swrite_bytes %.0f\n",d,$6*512,d,$10*512
  }' /proc/diskstats
  container_snapshot
  pg_snapshot
}

printf '# start_utc %s\n' "$(date -u +%FT%TZ)"
before=$(snapshot)
sleep "$seconds"
after=$(snapshot)
printf '# end_utc %s\n# counter delta\n' "$(date -u +%FT%TZ)"
printf '%s\n--\n%s\n' "$before" "$after" | awk '
  $1=="--" {second=1; next}
  !second {value[$1]=$2; generation[$1]=$3; next}
  {
    if (!($1 in value) || generation[$1]!=$3 || $2+0<value[$1]+0) print $1,"NA(reset_or_new)"
    else printf "%s %.12g\n",$1,$2-value[$1]
    delete value[$1]
  }
  END {for (key in value) print key,"NA(missing)"}
'
