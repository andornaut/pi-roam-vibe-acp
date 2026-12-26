// The provider's status and Settings face: Vibe's tools, its program, idle time, and the model list.
import {
  Field,
  Fieldset,
  Input,
  Stack,
  Switch,
  Text,
} from "@earendil-works/elanor-react";
import {
  type Access,
  ErrorLine,
  RowList,
  RowNote,
  type ThingSettingsProps,
  useAction,
  useMessages,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import {
  ModelsRefreshedRow,
  ModelsRow,
} from "@earendil-works/pi-roam/v1/web/providers";
import { useId, useState } from "react";

import {
  MAX_IDLE_MINUTES,
  type VibeModels,
  type VibeSettings,
  type VibeSettingsChange,
} from "./contract.ts";
import { messages } from "./messages.ts";

export const STATUS_READ = ["info"] as const;
export const SETTINGS_READ = [
  "info",
  "models",
  "modelsRefreshedAt",
  "settings",
  "commandPath",
] as const;

type Edit = Access<typeof VibeModels.contract, "edit"> | undefined;

export function VibeModelsStatus({
  held,
}: ThingSettingsProps<typeof VibeModels, typeof STATUS_READ>) {
  const { t } = useMessages(messages);
  return (
    <Text data-vibe-status={held.data.info.status}>{t("modelsStatus")}</Text>
  );
}

export function VibeModelsSettings({
  held,
  kept,
  readOnly,
}: ThingSettingsProps<typeof VibeModels, typeof SETTINGS_READ>) {
  const { commandPath, info, models, modelsRefreshedAt, settings } = held.data;
  const unavailable = readOnly || kept !== null;
  const manage = unavailable ? undefined : held.can.manage;
  const refresh = manage?.refreshModels;
  const refreshing = useAction(manage);
  const { t } = useMessages(messages);
  const edit = unavailable ? undefined : held.can.edit;
  return (
    <Stack
      align="stretch"
      gap="large"
      data-vibe-settings=""
      inert={edit === undefined}
    >
      <RowNote>{t("settingsNote")}</RowNote>
      {edit === undefined ? (
        <RowNote>
          {t(kept !== null ? "configKeptReadOnlyNote" : "readOnlyNote")}
        </RowNote>
      ) : null}
      <VibeOptions commandPath={commandPath} edit={edit} settings={settings} />
      <RowList>
        <ModelsRow models={models.rows} providerName={info.providerName} />
        <ModelsRefreshedRow
          refresh={
            refresh === undefined
              ? undefined
              : {
                  run: () => void refreshing.run((ctx) => refresh({}, ctx)),
                  pending: refreshing.pending,
                }
          }
          refreshedAt={modelsRefreshedAt}
        />
      </RowList>
      <ErrorLine text={refreshing.error} />
      {info.catalog.kind === "failed" ? (
        <ErrorLine text={info.catalog.details} />
      ) : null}
    </Stack>
  );
}

export function VibeOptions({
  commandPath,
  edit,
  settings,
}: {
  readonly commandPath: string;
  readonly edit: Edit;
  readonly settings: VibeSettings;
}) {
  const { t } = useMessages(messages);
  const action = useAction(edit);
  const turn = (change: VibeSettingsChange) =>
    void action.run((ctx) => edit!.configure(change, ctx));
  return (
    <Stack align="stretch" gap="small">
      <VibeSwitch
        checked={settings.ownTools}
        data={{ "data-vibe-own-tools": String(settings.ownTools) }}
        description={t("ownToolsHint")}
        disabled={action.pending}
        label={t("ownTools")}
        onChange={
          edit === undefined
            ? undefined
            : (ownTools: boolean) => turn({ ownTools })
        }
      />
      <VibeSwitch
        checked={settings.autoApprove}
        data={{ "data-vibe-auto-approve": String(settings.autoApprove) }}
        description={
          settings.ownTools
            ? t("autoApproveHint")
            : `${t("autoApproveHint")} ${t("autoApproveIdle")}`
        }
        disabled={action.pending}
        label={t("autoApprove")}
        onChange={
          edit === undefined
            ? undefined
            : (autoApprove: boolean) => turn({ autoApprove })
        }
      />
      <ErrorLine text={action.error} />
      <Fieldset.Root>
        <Fieldset.Legend>{t("sessionFields")}</Fieldset.Legend>
        <Stack align="stretch" gap="small">
          <VibeField
            change={(command) => ({ command })}
            edit={edit}
            field="command"
            hint={t("commandHint")}
            invalid={(typed) =>
              typed === "" || typed.startsWith("/")
                ? undefined
                : t("commandInvalid")
            }
            label={t("command")}
            placeholder={commandPath}
            value={settings.command}
          />
          <VibeField
            change={(typed) => ({ idleMinutes: Number(typed) })}
            edit={edit}
            field="idle-minutes"
            hint={t("idleMinutesHint")}
            invalid={(typed) =>
              /^[1-9]\d*$/.test(typed) && Number(typed) <= MAX_IDLE_MINUTES
                ? undefined
                : t("idleMinutesInvalid")
            }
            label={t("idleMinutes")}
            value={String(settings.idleMinutes)}
          />
        </Stack>
      </Fieldset.Root>
    </Stack>
  );
}

/** A switch whose accessible name is its visible label, with help as its description. */
function VibeSwitch({
  checked,
  data,
  description,
  disabled,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly data: Readonly<Record<`data-${string}`, string | undefined>>;
  readonly description: string;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: ((checked: boolean) => void) | undefined;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;
  return (
    <Field.Root>
      <Stack direction="row" gap="small" align="center">
        <Switch.Root
          id={id}
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          checked={checked}
          disabled={disabled || onChange === undefined}
          onCheckedChange={onChange}
          {...data}
        >
          <Switch.Thumb />
        </Switch.Root>
        <Field.Label id={labelId} htmlFor={id}>
          {label}
        </Field.Label>
      </Stack>
      <Field.Description id={descriptionId}>{description}</Field.Description>
    </Field.Root>
  );
}

function VibeField({
  change,
  edit,
  field,
  hint,
  invalid,
  label,
  placeholder,
  value,
}: {
  readonly field: string;
  readonly label: string;
  readonly hint: string;
  readonly value: string;
  readonly edit: Edit;
  readonly change: (typed: string) => VibeSettingsChange;
  readonly invalid: (typed: string) => string | undefined;
  readonly placeholder?: string;
}) {
  const id = useId();
  const descriptionId = `${id}-description`;
  const action = useAction(edit);
  const [draft, setDraft] = useState<string>();
  const typed = (draft ?? value).trim();
  const dirty = typed !== value;
  const problem = dirty ? invalid(typed) : undefined;
  const save = async () => {
    if (
      edit === undefined ||
      !dirty ||
      problem !== undefined ||
      action.pending
    ) {
      return;
    }
    const result = await action.run((ctx) =>
      edit.configure(change(typed), ctx),
    );
    if (result.kind === "done") {
      // Preserve a newer draft entered while the save was pending.
      setDraft((current) => (current === draft ? undefined : current));
    }
  };
  if (edit === undefined) {
    return (
      <RowList>
        <ValueRow
          data={{ [`data-vibe-${field}`]: value }}
          label={label}
          value={value}
        />
      </RowList>
    );
  }
  return (
    <Field.Root invalid={problem !== undefined}>
      <Field.Label htmlFor={id}>{label}</Field.Label>
      <Input
        id={id}
        aria-describedby={descriptionId}
        aria-label={label}
        autoComplete="off"
        onBlur={() => void save()}
        onValueChange={setDraft}
        placeholder={placeholder}
        value={draft ?? value}
        {...{ [`data-vibe-${field}`]: value }}
      />
      <Field.Description id={descriptionId}>{hint}</Field.Description>
      <ErrorLine text={problem ?? action.error} />
    </Field.Root>
  );
}
