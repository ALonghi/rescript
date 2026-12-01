"use client";

import { useEditorStore } from "@/lib/store";
import Image from "next/image";
import logo from "@/assets/logo.png";
import { useWindowChrome } from "@/hooks/useWindowChrome";
import { goToProjects } from "@/lib/projectNavigation";
import { useI18n } from "./I18nProvider";
import ProjectSwitcher from "./ProjectSwitcher";
import SaveStatus from "./SaveStatus";

export default function TopBar({ children }: { children?: React.ReactNode }) {
  const { t } = useI18n();
  const { draggable, trafficLights } = useWindowChrome();
  const hasProject = useEditorStore((s) => s.videoFile !== null);

  return (
    <header
      className={`flex h-13 shrink-0 items-center gap-2 border-b border-zinc-200 bg-white px-3 dark:border-zinc-800 dark:bg-zinc-900 ${
        draggable ? "app-drag" : ""
      }`}
    >
      {/* From md up both sides share the leftover width equally, which centres
          the project switcher in the window. A side whose buttons need more
          than its share keeps them, nudging the switcher over (and finally
          truncating it) instead of letting the two overlap. Narrower, the
          switcher simply follows the logo. The traffic-light inset sits on this
          side so it counts toward that balance. */}
      <div
        className={`flex shrink-0 items-center gap-2 transition-[padding-left] duration-200 ease-out md:flex-1 ${
          trafficLights ? "pl-19" : ""
        }`}
      >
        <button
          type="button"
          // Asks first if leaving would cancel work in progress or drop
          // edits that couldn't be saved.
          onClick={() => void goToProjects(t)}
          title={t("switcher.allProjects")}
          aria-label={t("switcher.allProjects")}
          className="app-no-drag flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        >
          <Image
            src={logo}
            alt=""
            width={18}
            height={18}
            priority
            className="rounded-sm"
          />
        </button>
        {/* Narrow screens give the wordmark's room to the project name. */}
        <span
          className={`shrink-0 text-sm font-semibold tracking-tight text-zinc-800 dark:text-zinc-100 ${
            hasProject ? "hidden md:inline" : ""
          }`}
        >
          Rescript
        </span>
      </div>

      <ProjectSwitcher />
      <SaveStatus />

      <div className="ml-auto flex shrink-0 justify-end md:flex-1">
        <div className="app-no-drag flex shrink-0 items-center gap-1">{children}</div>
      </div>
    </header>
  );
}
