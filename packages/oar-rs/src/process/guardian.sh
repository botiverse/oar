# Only numeric arguments from the spawning host. fd 1 initially holds a copy
# of the runtime's input so host death cannot deliver EOF ahead of the scan.
exec 3>&1 1>/dev/null
trap '' HUP INT
root=$1
host=$2
grace_ms=$3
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
            # Send TERM only to the validated runtime group. Detached
            # descendants are still covered by the final ownership scan.
            if (phase=="term" && (born[root]!=start || g!=root)) continue
            if (g>1 && !(g in spare)) { if (!(g in sent)) print "group",g; sent[g]=1 }
            else print "pid",p
        }
    }'
}
saved=$(table | owned save)
[ -n "$saved" ] || exit 0
signal_owned() {
    { printf '%s\n' "$saved"; table; } | owned "$1" | while read -r kind id; do
        case "$kind" in
            group) kill "-$2" -"$id" 2>/dev/null ;;
            pid) kill "-$2" "$id" 2>/dev/null ;;
        esac
    done
}
signal_owned term TERM
runtime_alive() {
    # kill -0 also succeeds for a zombie awaiting reaping by the new parent.
    ps -p "$root" -o stat=,lstart= | awk -v start="$identity" '
        $1 !~ /^Z/ { $1=""; sub(/^ +/,""); alive=($0==start) }
        END { exit !alive }'
}
while [ "$grace_ms" -gt 0 ] && runtime_alive; do
    if [ "$grace_ms" -ge 100 ]; then
        sleep 0.1
    else
        sleep "0.$(printf '%03d' "$grace_ms")"
    fi
    grace_ms=$((grace_ms - 100))
done
signal_owned finish KILL
exit 0
