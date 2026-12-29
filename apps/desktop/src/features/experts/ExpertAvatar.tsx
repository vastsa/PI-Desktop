/**
 * Shared Session Expert avatar rendering either a host-validated plugin image
 * (`data:image/...;base64,...`) or a crisp monogram / Sparkles fallback when
 * omitted or broken.
 */
import { useEffect, useState } from "react";
import { IconSparkles } from "../../components/icons";

/** Single-character avatar monogram derived from the Expert label. */
export function expertAvatarInitial(label: string): string {
  const first = Array.from(label.trim())[0];
  return first ? first.toUpperCase() : "";
}

export type ExpertAvatarProps = {
  label: string;
  avatarUrl?: string;
  size?: number;
  className?: string;
  unavailable?: boolean;
};

export function ExpertAvatar({
  label,
  avatarUrl,
  size = 18,
  className = "",
  unavailable = false,
}: ExpertAvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);

  const showImage = Boolean(avatarUrl) && !failed;
  const initial = expertAvatarInitial(label);
  const iconSize = Math.max(11, Math.round(size * 0.58));

  return (
    <span
      className={`expert-avatar${showImage ? " has-image" : ""}${unavailable ? " is-unavailable" : ""}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size, flexBasis: size }}
      aria-hidden="true"
      data-avatar-kind={showImage ? "image" : "fallback"}
    >
      {showImage ? (
        <img
          src={avatarUrl}
          alt=""
          className="expert-avatar-img"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        initial || <IconSparkles size={iconSize} />
      )}
    </span>
  );
}
