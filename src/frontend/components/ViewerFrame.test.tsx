import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ViewerFrame } from './ViewerFrame';

function showViewer() {
  render(
    <ViewerFrame title="Data lineage" lineage>
      {({ mode, changeMode }) => (
        <>
          <input aria-label="Selection" onKeyDown={event => event.preventDefault()} />
          <button onClick={() => changeMode('fullscreen')}>Maximize app</button>
          <button onClick={() => changeMode('unsupported')}>Other mode</button>
          <span>{mode}</span>
        </>
      )}
    </ViewerFrame>,
  );
  const dialog = screen.getByRole('region', { name: 'Data lineage' }) as HTMLDialogElement;
  // jsdom has no top layer. Real modal behavior is covered by the browser suite.
  dialog.close = vi.fn(() => { dialog.open = false; });
  dialog.showModal = vi.fn(() => { dialog.open = true; });
  return dialog;
}

describe('ViewerFrame', () => {
  it('keeps the same content mounted and gives Escape to a focused child first', () => {
    const dialog = showViewer();
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Orders' } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand viewer' }));
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('region')).toBe(dialog);
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input).toHaveValue('Orders');
    expect(screen.getByRole('button', { name: 'Expand viewer' })).toHaveFocus();
  });

  it('ignores unknown and repeated app requests and restores inline mode on cancel', () => {
    const dialog = showViewer();
    fireEvent.click(screen.getByText('Other mode'));
    expect(dialog.close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Maximize app'));
    fireEvent.click(screen.getByText('Maximize app'));
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(screen.getByText('inline')).toBeInTheDocument();
    expect(dialog.open).toBe(true);
  });
});
