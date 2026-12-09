import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { CustomDataRenderer } from './CustomDataRenderer';

describe('CustomDataRenderer', () => {
  it('renders a table with headers and stringified cells', () => {
    render(
      <CustomDataRenderer
        data={{
          type: 'table',
          headers: ['Name', '', 42, 'Info'],
          rows: [
            ['alice', { age: 3 }],
            'solo',
            [null, undefined],
          ],
        }}
      />,
    );
    const table = screen.getByRole('grid', { name: 'Structured data table' });
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((h) => h.textContent)).toEqual(['Name', 'Info']);

    const rows = within(table).getAllByRole('row');
    // header row + 3 body rows
    expect(rows).toHaveLength(4);
    const firstCells = within(rows[1]).getAllByRole('cell');
    expect(firstCells[0]).toHaveTextContent('alice');
    expect(within(firstCells[1]).getByText('{"age":3}').tagName).toBe('CODE');

    const secondCells = within(rows[2]).getAllByRole('cell');
    expect(secondCells[0]).toHaveTextContent('solo');
    expect(secondCells[1]).toHaveTextContent('');

    const thirdCells = within(rows[3]).getAllByRole('cell');
    expect(thirdCells[0]).toHaveTextContent('');
    expect(thirdCells[1]).toHaveTextContent('');
  });

  it('falls back to JSON when a table has no valid headers', () => {
    const data = { type: 'table', headers: ['', 1], rows: [] };
    const { container } = render(<CustomDataRenderer data={data} />);
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(container.querySelector('pre')?.textContent).toBe(JSON.stringify(data, null, 2));
  });

  it('falls back to JSON when table rows are not an array', () => {
    const data = { type: 'table', headers: ['A'], rows: 'nope' };
    const { container } = render(<CustomDataRenderer data={data} />);
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(container.querySelector('pre')?.textContent).toContain('"rows": "nope"');
  });

  it('renders json type using the value field when present', () => {
    const { container } = render(<CustomDataRenderer data={{ type: 'json', value: { a: 1 } }} />);
    expect(container.querySelector('pre')?.textContent).toBe(JSON.stringify({ a: 1 }, null, 2));
  });

  it('renders json type with the whole object when no value field', () => {
    const data = { type: 'json', other: true };
    const { container } = render(<CustomDataRenderer data={data} />);
    expect(container.querySelector('pre')?.textContent).toBe(JSON.stringify(data, null, 2));
  });

  it('falls back to String() when JSON serialisation throws', () => {
    const big = { type: 'json', value: BigInt(10) };
    const { container } = render(<CustomDataRenderer data={big} />);
    expect(container.querySelector('pre')?.textContent).toBe('10');
  });

  it('renders list items, stringifying objects', () => {
    render(<CustomDataRenderer data={{ type: 'list', items: ['one', 2, { k: 'v' }] }} />);
    const items = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['one', '2', '{"k":"v"}']);
  });

  it('falls back to JSON for a list without items array and unknown types', () => {
    const { container, rerender } = render(<CustomDataRenderer data={{ type: 'list', items: 'x' }} />);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(container.querySelector('pre')).not.toBeNull();

    rerender(<CustomDataRenderer data={{ type: 'chart', foo: 1 }} />);
    expect(container.querySelector('pre')?.textContent).toContain('"foo": 1');
  });
});
