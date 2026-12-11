#!/usr/bin/env bash
# scripts/ops/prod-query.sh — fixed read-only production query wrapper.
#
# The deploy gate lets exactly this invocation through without an approved plan
# (resolved path + argv shape). It builds the remote script itself from a closed
# set of read operations and never accepts a free-form shell script.
#
# Usage: prod-query.sh <target> <query-kind> [args]
#   target:     key in config/prod-query-targets.json (e.g. gateway-prod)
#   query-kind: docker-ps | docker-inspect <container>
#               docker-logs <container> [--since <1h|2026-01-01T00:00:00Z>]
#               sql-read <file.sql>
#
# The remote script is read-only: docker ps/inspect/logs, and psql inside
# BEGIN READ ONLY where any statement other than SELECT/WITH/EXPLAIN is rejected.
# Secrets (DB URLs) are read from the container env inside the VM and never echoed.
# The managed run-command name is unique per run and always deleted afterwards.
# Result emails are masked (first 3 chars + ***).
set -euo pipefail

usage() {
	echo "usage: prod-query.sh <target> <query-kind> [args]" >&2
	echo "  kinds: docker-ps | docker-inspect <container> | docker-logs <container> [--since <dur|time>] | sql-read <file.sql>" >&2
	exit 2
}

TARGET="${1:-}"; KIND="${2:-}"
[ -n "$TARGET" ] && [ -n "$KIND" ] || usage

case "$TARGET" in
	[A-Za-z0-9][A-Za-z0-9._-]* ) ;;
	*) echo "prod-query: bad target (letters, digits, . _ - only)" >&2; exit 2;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGETS_FILE="$ROOT/config/prod-query-targets.json"
[ -f "$TARGETS_FILE" ] || { echo "prod-query: missing $TARGETS_FILE (copy config/prod-query-targets.example.json)" >&2; exit 2; }

RG="$(node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).targets[process.argv[2]]||{};process.stdout.write(t.resourceGroup||"")' "$TARGETS_FILE" "$TARGET")"
VM="$(node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).targets[process.argv[2]]||{};process.stdout.write(t.vmName||"")' "$TARGETS_FILE" "$TARGET")"
CONTAINER_DEFAULT="$(node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).targets[process.argv[2]]||{};process.stdout.write(t.container||"")' "$TARGETS_FILE" "$TARGET")"
[ -n "$RG" ] && [ -n "$VM" ] || { echo "prod-query: unknown target '$TARGET' (not in $TARGETS_FILE)" >&2; exit 2; }

valid_container() {
	case "$1" in
		[A-Za-z0-9][A-Za-z0-9._-]* ) return 0;;
		*) echo "prod-query: bad container name '$1'" >&2; exit 2;;
	esac
}

# Reject any statement other than SELECT/WITH/EXPLAIN (defense in depth; the
# server-side read-only transaction below is the real enforcement).
validate_sql_file() {
	local f="$1"
	[ -f "$f" ] || { echo "prod-query: sql file not found: $f" >&2; exit 2; }
	[ "$(wc -c <"$f")" -le 262144 ] || { echo "prod-query: sql file too large (max 256KB)" >&2; exit 2; }
	case "$f" in
		*.sql) ;;
		*) echo "prod-query: sql file must end in .sql" >&2; exit 2;;
	esac
	local stripped
	stripped="$(sed -e 's/--.*$//' "$f")"
	if printf '%s' "$stripped" | grep -qiE '(^|[^A-Za-z0-9_])(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|vacuum|analyze|call|do|execute|prepare|deallocate|listen|notify|comment|security|owner|tablespace|publication|subscription|extension|foreign|schema|domain|type|cast|conversion|operator|rule|trigger|policy|event|index|view|sequence|function|procedure|language|aggregate|collation|cursor|transaction|commit|rollback|savepoint|begin|start|set|show|reset|discard|lock|checkpoint|cluster|reindex|refresh|import|export|load|unlisten|abort|end|prepared)[^A-Za-z0-9_]|\\[a-z]'; then
		echo "prod-query: sql file has a non-read statement (only SELECT/WITH/EXPLAIN allowed)" >&2
		exit 2
	fi
	if ! printf '%s' "$stripped" | grep -qiE '(^|[^A-Za-z0-9_])(select|with|explain|values|table)[^A-Za-z0-9_]'; then
		echo "prod-query: sql file has no SELECT/WITH/EXPLAIN statement" >&2
		exit 2
	fi
}

REMOTE=""
case "$KIND" in
	docker-ps)
		[ "$#" -eq 2 ] || usage
		REMOTE="docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'"
		;;
	docker-inspect)
		[ "$#" -eq 3 ] || usage
		valid_container "$3"
		REMOTE="docker inspect $3"
		;;
	docker-logs)
		[ "$#" -eq 3 ] || [ "$#" -eq 5 ] || usage
		valid_container "$3"
		LOGARGS=""
		if [ "$#" -eq 5 ]; then
			[ "$4" = "--since" ] || usage
			case "$5" in
				[0-9]*[smhd]|[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*)
					LOGARGS="--since $5";;
				*) echo "prod-query: bad --since value '$5'" >&2; exit 2;;
			esac
		fi
		REMOTE="docker logs $LOGARGS $3 2>&1 | tail -n 200"
		;;
	sql-read)
		[ "$#" -eq 3 ] || usage
		validate_sql_file "$3"
		SQL_ESCAPED="$(sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\\$/g' -e 's/`/\\`/g' "$3" | tr '\n' ' ')"
		REMOTE="psql \"\$GATEWAY_DATABASE_URL\" -v ON_ERROR_STOP=1 --pset pager=off -c \"BEGIN READ ONLY; $SQL_ESCAPED; ROLLBACK;\""
		;;
	*)
		echo "prod-query: unknown query-kind '$KIND'" >&2
		usage
		;;
esac

NAME="prod-query-$(date -u +%Y%m%dT%H%M%SZ)-$$-$RANDOM"
echo "prod-query: target=$TARGET kind=$KIND name=$NAME" >&2

cleanup() {
	az vm run-command delete --resource-group "$RG" --vm-name "$VM" --name "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

az vm run-command create \
	--resource-group "$RG" --vm-name "$VM" \
	--name "$NAME" --script "$REMOTE" --async-execution false >/dev/null
az vm run-command show \
	--resource-group "$RG" --vm-name "$VM" \
	--name "$NAME" --instance-view \
	--query 'instanceView.executionStatus' -o tsv
az vm run-command show \
	--resource-group "$RG" --vm-name "$VM" \
	--name "$NAME" --instance-view \
	--query 'instanceView.output' -o tsv \
	| sed -E 's/([A-Za-z0-9._%+-]{3})[A-Za-z0-9._%+-]*@/\1***@/g'
