export const CONTACT_PROPERTY_TYPES = [
  "text",
  "number",
  "select",
  "date",
  "file",
] as const;

export type ContactPropertyType = (typeof CONTACT_PROPERTY_TYPES)[number];

export function isContactPropertyType(v: string): v is ContactPropertyType {
  return (CONTACT_PROPERTY_TYPES as readonly string[]).includes(v);
}

export type ContactPropertyDef = {
  id: string;
  key: string;
  label: string;
  field_type: ContactPropertyType;
  options: string[];
  required: boolean;
  sort_order: number;
  is_active: boolean;
};

export type ContactPropertyValue = {
  field_def_id: string;
  value_text: string | null;
  value_date: string | null;
  value_file_url: string | null;
  updated_at?: string;
};
