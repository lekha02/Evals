import { Suspense } from "react";
import Detail from "./Detail";

export default function Page() {
  return (
    <Suspense fallback={<p className="text-sm text-zinc-500">Loading…</p>}>
      <Detail />
    </Suspense>
  );
}
