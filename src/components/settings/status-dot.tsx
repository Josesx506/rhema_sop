export function StatusDot({
  running,
  label,
}: {
  running: boolean
  /** Overrides the running-state text ("Listening"). */
  label?: string
}) {
  return (
    <div className="flex items-center gap-1.5">
      <div
        className={`size-2 rounded-full ${
          running ? "bg-emerald-500 animate-pulse" : "bg-muted-foreground/30"
        }`}
      />
      <span className="text-[0.625rem] text-muted-foreground">
        {running ? (label ?? "Listening") : "Stopped"}
      </span>
    </div>
  )
}
