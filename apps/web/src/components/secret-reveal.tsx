import { Button } from "@cockpit-chess/ui/components/button";
import { CodeSnippet } from "@cockpit-chess/ui/components/code-snippet";
import { CopyField } from "@cockpit-chess/ui/components/copy-field";
import { toast } from "@cockpit-chess/ui/components/sileo";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

const MASK = "••••••••";

export function SecretReveal({
  value,
  label,
  copyLabel,
  onCopied,
  secretPart,
  multiline = false,
}: {
  value: string;
  label: string;
  copyLabel: string;
  onCopied: () => void;
  /** The embedded credential when the surrounding command or config can be shown. */
  secretPart?: string;
  multiline?: boolean;
}) {
  const { t } = useTranslation(["common", "errors"]);
  const [visible, setVisible] = useState(false);
  const toggleLabel = t(visible ? "common:secret.hide" : "common:secret.show", { label });

  // Only the clipboard receives the original value while the display is masked.
  const masked =
    secretPart && value.includes(secretPart)
      ? value.replaceAll(secretPart, MASK)
      : value
          .split("\n")
          .map(() => MASK)
          .join("\n");
  const display = visible ? value : masked;
  const copyProps = {
    className: "min-w-0 flex-1",
    copyLabel,
    onCopied,
    onCopyError: () =>
      toast.error(visible ? t("errors:couldNotCopy") : t("common:secret.copyFailed")),
  };

  return (
    <div className="flex min-w-0 items-start gap-1">
      {multiline ? (
        <CodeSnippet code={value} displayCode={display} {...copyProps} />
      ) : (
        <CopyField value={value} displayValue={display} {...copyProps} />
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="min-h-[44px] min-w-[44px] shrink-0"
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setVisible(!visible)}
      >
        {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
      </Button>
    </div>
  );
}
