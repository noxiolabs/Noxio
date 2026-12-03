/**
 * @file AspectSelector.jsx
 * @description Aspect ratio pill buttons for the Create panel. Shown only for
 * models whose workflows honour an output size (FLUX.2 Klein).
 */

import React from 'react';

/** @type {Array<{ id: string, label: string }>} */
const ASPECTS = [
  { id: '1:1',  label: 'Square 1:1'    },
  { id: '4:5',  label: 'Portrait 4:5'  },
  { id: '3:4',  label: 'Portrait 3:4'  },
  { id: '16:9', label: 'Wide 16:9'     },
];

/**
 * @param {{ value: string, onChange: (aspect: string) => void, disabled?: boolean }} props
 */
export default function AspectSelector({ value, onChange, disabled = false }) {
  return (
    <div>
      <p className="text-[10px] text-fg-dim uppercase tracking-wider mb-2">Aspect Ratio</p>
      <div className="flex flex-wrap gap-2">
        {ASPECTS.map(({ id, label }) => (
          <button
            key={id}
            onClick={() => !disabled && onChange(id)}
            disabled={disabled}
            className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
              value === id
                ? 'bg-accent text-white'
                : 'bg-card text-fg-muted hover:bg-raise hover:text-fg'
            } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
