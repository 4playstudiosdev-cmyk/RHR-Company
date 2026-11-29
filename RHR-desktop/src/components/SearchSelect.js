import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';

// A dropdown you can also TYPE in to filter (vehicles, drivers, …). Click it and
// the full list opens like a normal dropdown; start typing and it narrows down.
// Drop-in for <select>: onChange gets an event-like { target: { value } }.
// options: [{ value, label, sub? }]. Keyboard: ↑ ↓ Enter Esc.
export default function SearchSelect({
  value, onChange, options = [], placeholder = 'Select…', disabled = false,
  emptyLabel = null, size = 'md', className = '', noun = 'items',
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const boxRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  const selected = options.find((o) => String(o.value) === String(value ?? '')) || null;
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = emptyLabel != null ? [{ value: '', label: emptyLabel, empty: true }, ...options] : options;
    if (!q) return base;
    const words = q.split(/\s+/);
    return base.filter((o) => !o.empty && words.every((w) => `${o.label} ${o.sub || ''}`.toLowerCase().includes(w)));
  }, [options, query, emptyLabel]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) { setOpen(false); setQuery(''); } };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  useEffect(() => { setActive(0); }, [query, open]);
  useEffect(() => {
    const el = listRef.current?.children?.[active];
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const pick = (o) => { onChange({ target: { value: o ? o.value : '' } }); setOpen(false); setQuery(''); };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, list.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') { if (open) { e.preventDefault(); if (list[active]) pick(list[active].empty ? null : list[active]); } }
    else if (e.key === 'Escape') { setOpen(false); setQuery(''); }
  };

  const sm = size === 'sm';
  return (
    <div ref={boxRef} className={`relative ${className}`}>
      <div
        className={`flex items-center gap-2 w-full border rounded-lg bg-white transition-shadow ${sm ? 'px-2 py-1.5 text-xs' : 'px-3 py-2.5 text-sm'} ${
          open ? 'border-navy ring-2 ring-navy' : 'border-gray-300'
        } ${disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-text'}`}
        onClick={() => { if (!disabled) { setOpen(true); inputRef.current?.focus(); } }}
      >
        <Search size={sm ? 12 : 15} className="text-gray-400 flex-shrink-0" />
        <input
          ref={inputRef}
          type="text"
          disabled={disabled}
          value={open ? query : (selected ? selected.label : '')}
          placeholder={selected && open ? selected.label : (emptyLabel && !selected ? emptyLabel : placeholder)}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          className="flex-1 min-w-0 bg-transparent outline-none text-gray-800 placeholder-gray-400"
          autoComplete="off"
        />
        {selected && !disabled && emptyLabel != null && (
          <button type="button" title="Clear" onMouseDown={(e) => { e.preventDefault(); pick(null); }} className="text-gray-400 hover:text-gray-700 flex-shrink-0">
            <X size={sm ? 12 : 15} />
          </button>
        )}
        <ChevronDown size={sm ? 13 : 16} className="text-gray-400 flex-shrink-0" />
      </div>

      {open && (
        <div className={`absolute z-50 mt-1 bg-white border border-gray-200 rounded-xl shadow-xl overflow-hidden ${sm ? 'min-w-[220px]' : 'w-full'}`} style={sm ? { width: 'max-content', maxWidth: 320 } : undefined}>
          <div ref={listRef} className="max-h-64 overflow-y-auto py-1">
            {list.length === 0 ? (
              <p className="px-3 py-3 text-sm text-gray-400">Nothing matches “{query}”</p>
            ) : list.map((o, i) => (
              <button
                type="button"
                key={`${o.value}-${i}`}
                onMouseDown={(e) => { e.preventDefault(); pick(o.empty ? null : o); }}
                onMouseEnter={() => setActive(i)}
                className={`w-full text-left px-3 py-2 ${sm ? 'text-xs' : 'text-sm'} flex flex-col ${i === active ? 'bg-navy-chip' : ''} ${String(o.value) === String(value ?? '') && !o.empty ? 'font-semibold text-navy' : 'text-gray-700'}`}
              >
                <span>{o.label}</span>
                {o.sub && <span className="text-[11px] text-gray-400">{o.sub}</span>}
              </button>
            ))}
          </div>
          <div className="px-3 py-1.5 border-t border-gray-100 text-[11px] text-gray-400">{list.filter((o) => !o.empty).length} of {options.length} {noun}</div>
        </div>
      )}
    </div>
  );
}
