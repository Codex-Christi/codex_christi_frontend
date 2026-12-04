import { type FC, useMemo } from 'react';
import { getColorAndSizeLabels, toCartOptions, type CartOptionLike } from './cartOptionHelpers';

const SizeAndColorElem: FC<{
  options: CartOptionLike[];
  className?: string;
}> = ({ options, className }) => {
  const { color, size } = useMemo(() => getColorAndSizeLabels(toCartOptions(options)), [options]);
  if (!color && !size) return null;

  return (
    <div className={`flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 ${className ?? ''}`}>
      {color && <p className='capitalize'>Color: {color}</p>}
      {size && <p>Size: {size.toUpperCase()}</p>}
    </div>
  );
};

export default SizeAndColorElem;
