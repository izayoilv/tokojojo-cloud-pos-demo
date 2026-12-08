import { ShieldCheck } from "lucide-solid";
import { createSignal, For, Show } from "solid-js";

import { roleMeta } from "../../app/rbac";
import {
  demoAccountLabel,
  demoHideAccountLabel,
  demoPassword,
  demoPasswordLabel,
  demoRoleHeading,
} from "../../data/mock/demoAuth";
import { users } from "../../data/mock/mock";

export default function DemoAccounts(props: {
  onPick: (username: string, password: string) => void;
}) {
  const [showDemo, setShowDemo] = createSignal(false);

  return (
    <>
      <button
        type="button"
        class="mt-4 flex w-full cursor-pointer items-center justify-center gap-2 text-xs font-semibold text-ink-muted hover:text-ink"
        onClick={() => setShowDemo((value) => !value)}
      >
        <ShieldCheck size={14} />
        {showDemo() ? demoHideAccountLabel : demoAccountLabel}
      </button>

      <Show when={showDemo()}>
        <div class="mt-3 rounded-[6px] border border-line bg-subtle p-3">
          <p class="mb-2 text-xs font-bold tracking-wide text-ink-muted uppercase">
            {demoRoleHeading}
          </p>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <For each={users}>
              {(user) => (
                <button
                  type="button"
                  onClick={() => props.onPick(user.username, demoPassword)}
                  class="cursor-pointer rounded-[6px] border border-line bg-surface px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary-soft"
                >
                  <span class="flex items-center justify-between gap-2 text-xs font-bold text-ink">
                    {user.username}
                    <span
                      class="rounded-full px-1.5 py-px text-xs font-extrabold"
                      style={{
                        background: `${roleMeta[user.role].color}18`,
                        color: roleMeta[user.role].color,
                      }}
                    >
                      {user.role}
                    </span>
                  </span>
                  <span class="mt-0.5 block text-xs text-ink-muted">
                    {user.name}
                  </span>
                </button>
              )}
            </For>
          </div>
          <p class="mt-2 text-xs text-ink-muted">
            {demoPasswordLabel}: <b>{demoPassword}</b>
          </p>
        </div>
      </Show>
    </>
  );
}
