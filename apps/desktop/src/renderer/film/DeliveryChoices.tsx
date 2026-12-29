import type { CaptionExport, ExportFormat, OutputOptions } from '@picreation/kernel/shared/filmExport'

export type Size = NonNullable<OutputOptions['size']>
export type Quality = NonNullable<OutputOptions['quality']>

export const formats: readonly { value: ExportFormat; label: string }[] = [
  { value: 'mp4', label: 'MP4' },
  { value: 'webm', label: 'WebM' },
]
export const qualities: readonly { value: Quality; label: string }[] = [
  { value: 'draft', label: '草稿' },
  { value: 'standard', label: '标准' },
  { value: 'high', label: '高质量' },
]
export const resolutions: readonly { size: Size; platform?: string }[] = [
  { size: { width: 1920, height: 1080 }, platform: 'B 站 / YouTube · 16:9' },
  { size: { width: 1080, height: 1920 }, platform: '抖音 / 视频号 · 9:16' },
  { size: { width: 1080, height: 1440 }, platform: '小红书 · 3:4' },
  { size: { width: 1080, height: 1080 }, platform: '方形动态 · 1:1' },
  { size: { width: 1280, height: 720 } },
  { size: { width: 720, height: 1280 } },
  { size: { width: 2560, height: 1440 } },
  { size: { width: 3840, height: 2160 } },
  { size: { width: 2160, height: 3840 } },
]
export const dimensions = ({ width, height }: Size) => `${width} × ${height}`
export const captionOptions: readonly { value: CaptionExport; label: string }[] = [
  { value: 'none', label: '不导出' },
  { value: 'srt', label: '单独 SRT' },
  { value: 'embedded', label: '内嵌字幕' },
  { value: 'burn', label: '烧录字幕' },
]

export const toggleChoice = <T,>(values: T[], item: T) =>
  values.includes(item) ? values.filter((value) => value !== item) : [...values, item]

export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: T | T[]
  options: readonly { value: T; label: string; disabled?: boolean }[]
  onChange(value: T): void
  disabled?: boolean
}) {
  return (
    <fieldset className="film-export-choice" disabled={disabled}>
      <legend>{label}</legend>
      <div>
        {options.map((option) => (
          <label key={option.value}>
            <input
              type={Array.isArray(value) ? 'checkbox' : 'radio'}
              name={label}
              aria-label={`${label} ${option.label}`}
              checked={Array.isArray(value) ? value.includes(option.value) : value === option.value}
              disabled={option.disabled}
              onChange={() => onChange(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}
