import { useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import RadioButtonGroup from './RadioButtonGroupWithText';
import type {
  ColorAttribute,
  SizeAttribute,
  ProductOption,
  LabelAttribute,
} from '@/lib/merchizeStorefront/productTypes';
import { useCurrentVariant } from './currentVariantStore';
import {
  buildProductRadioOptions,
  type ProductOptionKind,
  type ProductOptionLayoutGroup,
} from '@/lib/merchizeStorefront/productOptionLayout';
import { Skeleton } from '../../primitives/skeleton';
import ProductSizeGuide from './ProductSizeGuide';
import styles from './ProductDetails.module.css';

interface VariantAttributeSelectorProps {
  title: string;
  attribute: ProductOptionKind;
  options: ProductOption[];
}

const VariantAttributeSelector = ({
  title,
  attribute,
  options,
}: VariantAttributeSelectorProps) => {
  const { selectedValue, setSize, setColor, setLabel } = useCurrentVariant(
    useShallow((state) => ({
      selectedValue: state.currentVariantOptions[attribute],
      setSize: state.setSize,
      setColor: state.setColor,
      setLabel: state.setLabel,
    })),
  );

  const radioOptions = useMemo(
    () => buildProductRadioOptions(options, attribute),
    [options, attribute],
  );

  const onChange = useCallback(
    (value: string | { name: string; value: string }) => {
      const raw = typeof value === 'string' ? value : value?.value;
      if (!raw) return;

      const normalized = raw.toLowerCase();

      const matched = options.find((opt) => opt.value.toLowerCase() === normalized);

      if (!matched) {
        console.warn(`[VariantAttributeSelector:${attribute}] No option matched for value:`, value);
        return;
      }

      switch (attribute) {
        case 'size':
          setSize(matched as SizeAttribute);
          break;
        case 'color':
          setColor(matched as ColorAttribute);
          break;
        case 'label':
          setLabel(matched as LabelAttribute);
          break;
        default:
          console.warn('[VariantAttributeSelector] Unsupported attribute:', attribute);
      }
    },
    [attribute, options, setSize, setColor, setLabel],
  );

  if (radioOptions.length === 0) return null;

  return (
    <div className={`${styles.optionGroup} space-y-1`}>
      <h4 className='text-xl'>{title}</h4>
      <RadioButtonGroup
        options={radioOptions}
        selectedValue={selectedValue}
        onChange={onChange}
        groupLabel={title}
      />
      {attribute === 'size' && <ProductSizeGuide />}
    </div>
  );
};

export default VariantAttributeSelector;

const ignorePlaceholderSelection = () => {};

export function VariantAttributeSkeleton({ title, options }: ProductOptionLayoutGroup) {
  return (
    <div className={`${styles.optionGroup} space-y-1`}>
      <Skeleton className='w-fit bg-white/10'>
        <h4 className='invisible text-xl'>{title}</h4>
      </Skeleton>
      <RadioButtonGroup options={options} onChange={ignorePlaceholderSelection} isLoading />
    </div>
  );
}
