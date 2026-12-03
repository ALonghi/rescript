"use client";

import { useId, type ReactNode } from "react";
import { useI18n } from "../I18nProvider";
import { Collapsible, Slider, Switch } from "../captions/controls";
import { strengthLabel } from "./audioModel";

/**
 * One tool in the audio panel: its name, one line on what it does to this
 * recording, and a switch; switched on, what it offers grows open beneath
 * (a strength, what it changed). Without a switch (`toggle` false) the line
 * says why there's nothing to switch on.
 */
export default function ToolSection({
  title,
  detail,
  checked,
  onChange,
  toggle = true,
  children,
}: {
  title: string;
  detail: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
  toggle?: boolean;
  /** Shown while switched on. */
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId}>
      <div className="flex items-start gap-3 py-3">
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-[13px] font-medium text-zinc-900 dark:text-zinc-50">
            {title}
          </h3>
          <p className="mt-0.5 text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">{detail}</p>
        </div>
        {toggle && (
          <span className="mt-0.5 flex">
            <Switch labelledBy={titleId} checked={checked} onChange={onChange} />
          </span>
        )}
      </div>
      {children && (
        <Collapsible open={checked && toggle}>
          <div className="pb-3">{children}</div>
        </Collapsible>
      )}
    </section>
  );
}

/** A tool's strength: a slider read as a word (Gentle, Balanced, Strong), the percentage on hover. */
export function StrengthRow({
  tool,
  amount,
  onChange,
}: {
  /** The tool's name, for the slider's accessible name. */
  tool: string;
  amount: number;
  onChange: (amount: number) => void;
}) {
  const { t } = useI18n();
  const strength = t(strengthLabel(amount));
  const percent = Math.round(amount * 100);
  return (
    <div className="flex min-h-9 items-center gap-3 pointer-coarse:min-h-11">
      <span className="w-16 shrink-0 truncate text-[12px] text-zinc-500 dark:text-zinc-400">
        {t("audio.level.strength")}
      </span>
      <Slider
        label={t("audio.strengthOf", { tool })}
        value={Math.max(0.1, amount)}
        min={0.1}
        max={1}
        step={0.05}
        valueText={t("audio.level.strengthValue", { strength, percent })}
        onChange={onChange}
      />
      <span
        title={`${percent}%`}
        className="w-[4.5rem] shrink-0 truncate text-right text-[12px] font-medium text-zinc-700 dark:text-zinc-200"
      >
        {strength}
      </span>
    </div>
  );
}
