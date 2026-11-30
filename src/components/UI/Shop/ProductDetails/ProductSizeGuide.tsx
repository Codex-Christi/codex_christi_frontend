'use client';

import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/UI/primitives/dialog';
import { useProductDetailsContext } from '.';
import { readProductSizeChart, type ProductSizeChart } from './sizeGuide';
import styles from './ProductDetails.module.css';

function useSizeChart(productId: string) {
  const [value, setValue] = useState<{ productId: string; chart: ProductSizeChart | null } | null>(
    null,
  );

  useEffect(() => {
    let previous = '';
    const productRoot = [...document.querySelectorAll<HTMLElement>('[data-product-details]')].find(
      (element) => element.dataset.productDetails === productId,
    );
    if (!productRoot) return;
    const findDescription = (scope: ParentNode) =>
      [...scope.querySelectorAll<HTMLElement>('[data-product-description]')].find(
        (element) => element.dataset.productDescription === productId,
      );
    const read = (scope: ParentNode) => {
      const description = findDescription(scope);
      const chart = description ? readProductSizeChart(description) : null;
      const serialized = JSON.stringify(chart);
      if (serialized !== previous) {
        previous = serialized;
        setValue({ productId, chart });
      }
    };
    // The description can stream later; observe this product, never the whole page.
    const observer = new MutationObserver(() => read(productRoot));
    observer.observe(productRoot, { childList: true, subtree: true, characterData: true });
    read(productRoot);
    return () => observer.disconnect();
  }, [productId]);

  return value?.productId === productId ? value.chart : null;
}

export default function ProductSizeGuide() {
  const { productId } = useProductDetailsContext();
  const chart = useSizeChart(productId);
  if (!chart) return null;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type='button' className={styles.sizeGuideTrigger}>
          Size guide
        </button>
      </DialogTrigger>
      <DialogContent className={styles.sizeGuideDialog}>
        <DialogHeader className={styles.sizeGuideHeader}>
          <DialogTitle className={styles.sizeGuideTitle}>Size guide</DialogTitle>
          <DialogDescription className={styles.sizeGuideDescription}>
            {chart.description}
          </DialogDescription>
        </DialogHeader>
        <div
          className={styles.sizeGuideTable}
          role='region'
          aria-label='Product size chart'
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                {chart.headers.map((header, index) => (
                  <th scope='col' key={index}>
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {chart.rows.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, column) => (
                    <td key={column}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <button type='button' className={styles.sizeGuideClose}>
              Close
            </button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
