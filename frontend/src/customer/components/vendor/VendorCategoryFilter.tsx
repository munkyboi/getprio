import { useState } from "react";
import {
  Combobox, ComboboxChip, ComboboxChips, ComboboxChipsInput,
  ComboboxContent, ComboboxEmpty, ComboboxItem, ComboboxList,
  ComboboxValue, useComboboxAnchor,
} from "../shadcn/combobox";
import "./vendor-category-filter.css";

type Props = Readonly<{ options: string[]; value: string[]; onChange: (value: string[]) => void }>;

export function VendorCategoryFilter({ options, value, onChange }: Props) {
  const anchor = useComboboxAnchor();
  const [limitMessage, setLimitMessage] = useState("");
  function updateSelection(next: string[]) {
    if (next.length > 20) {
      setLimitMessage("Choose up to 20 categories.");
      return;
    }
    setLimitMessage("");
    onChange(next);
  }
  return (
    <div className="customer-category-filter">
      <label htmlFor="vendor-category-search">Categories</label>
      <Combobox multiple autoHighlight items={options} value={value} onValueChange={updateSelection}>
        <ComboboxChips ref={anchor} className="customer-category-chips">
          <ComboboxValue>
            {(values: string[]) => <>
              {values.map((category) => <ComboboxChip key={category} removeLabel={`Remove ${category}`}><span className="customer-category-chip-label">{category}</span></ComboboxChip>)}
              <ComboboxChipsInput id="vendor-category-search" placeholder={values.length ? "Add a category" : "All categories"} />
            </>}
          </ComboboxValue>
        </ComboboxChips>
        <ComboboxContent anchor={anchor} className="customer-category-popup">
          <ComboboxEmpty>No categories found.</ComboboxEmpty>
          <ComboboxList>{(item: string) => <ComboboxItem key={item} value={item}><span className="customer-category-option-label">{item}</span></ComboboxItem>}</ComboboxList>
        </ComboboxContent>
      </Combobox>
      {limitMessage ? <p role="status">{limitMessage}</p> : null}
    </div>
  );
}
