# Only numeric arguments from the spawning host. fd 1 initially holds a copy
# of the runtime's input so host death cannot deliver EOF ahead of the scan.
exec 3>&1 1>/dev/null
trap '' HUP INT
root=$1
host=$2
identity=$(ps -p "$root" -o ppid=,pgid=,lstart= | awk -v h="$host" -v r="$root" '
  $1==h && $2==r && r>1 { $1=$2=""; sub(/^ +/,""); print }')
[ -n "$identity" ] || exit 0

while IFS= read -r action; do
    case "$action" in
        release) exit 0 ;;
        eof) exec 3>&- ;;
    esac
done

# No release means the host disappeared. Match PID and start time again,
# follow descendants (including other groups), and never signal a group
# containing an unowned process.
table() { ps -A -o pid=,ppid=,pgid=,lstart=; }
owned() {
    awk -v root="$root" -v start="$identity" -v host="$host" -v me="$$" -v phase="$1" '
    $1=="saved" { p=$2; $1=$2=""; sub(/^ +/,""); saved[p]=$0; next }
    { p=$1; parent[p]=$2; group[p]=$3; $1=$2=$3=""; sub(/^ +/,""); born[p]=$0 }
    END {
        if (born[root]==start) mine[root]=1
        for (p in saved) if (born[p]==saved[p]) mine[p]=1
        do {
            changed=0
            for (p in born) if (!(p in mine) && (parent[p] in mine)) { mine[p]=1; changed=1 }
        } while (changed)
        for (p in born) if (!(p in mine) || p==me || p==host || p<=1) spare[group[p]]=1
        for (p in mine) {
            if (p<=1 || p==me || p==host) continue
            if (phase=="save") { print "saved",p,born[p]; continue }
            g=group[p]
            if (g>1 && !(g in spare)) { if (!(g in sent)) print "group",g; sent[g]=1 }
            else print "pid",p
        }
    }'
}
saved=$(table | owned save)
[ -n "$saved" ] || exit 0
# The root was just validated. Terminate the leader first and allow a short
# grace period for shutdown, then revalidate the entire saved tree.
kill -TERM "$root" 2>/dev/null
sleep 0.3
{ printf '%s\n' "$saved"; table; } | owned finish | while read -r kind id; do
    case "$kind" in
        group) kill -KILL -"$id" 2>/dev/null ;;
        pid) kill -KILL "$id" 2>/dev/null ;;
    esac
done
