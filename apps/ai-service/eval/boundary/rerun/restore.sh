#!/bin/sh
# Restore local eval DBs to the seeded snapshot: truncate every public table, reload data only.
set -e
docker exec cmeval-pg psql -q -U codementor -d codementor_eval -v ON_ERROR_STOP=1 -c "DO \$\$ DECLARE t text; BEGIN SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') INTO t FROM pg_tables WHERE schemaname = 'public'; EXECUTE 'TRUNCATE ' || t || ' RESTART IDENTITY CASCADE'; END \$\$;"
docker exec cmeval-pg pg_restore -U codementor -d codementor_eval --data-only --disable-triggers --single-transaction /tmp/seeded.dump
docker exec cmeval-mongo mongorestore --quiet --drop --archive=/tmp/seeded.archive --nsInclude='codementor_eval.exercise_contents' --nsInclude='codementor_eval.lesson_contents'
