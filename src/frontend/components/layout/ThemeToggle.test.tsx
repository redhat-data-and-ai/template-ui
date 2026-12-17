import { describe, it, expect } from 'vitest';
import { Provider } from 'react-redux';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTestStore } from '../../test-utils/createTestStore';
import { setTheme } from '../../redux/slices/userSettings';
import { ThemeToggle } from './ThemeToggle';

function renderToggle(theme: 'light' | 'dark') {
  const store = createTestStore();
  store.dispatch(setTheme(theme));
  render(
    <Provider store={store}>
      <ThemeToggle />
    </Provider>,
  );
  return store;
}

describe('ThemeToggle', () => {
  it('offers light mode with a sun icon while dark', () => {
    renderToggle('dark');
    const button = screen.getByRole('button', { name: 'Switch to light mode' });
    expect(button).toHaveAttribute('title', 'Switch to light mode');
    expect(button.querySelector('svg.lucide-sun')).not.toBeNull();
  });

  it('offers dark mode with a moon icon while light', () => {
    renderToggle('light');
    const button = screen.getByRole('button', { name: 'Switch to dark mode' });
    expect(button.querySelector('svg.lucide-moon')).not.toBeNull();
  });

  it('flips the theme in the store on each click', async () => {
    const store = renderToggle('dark');
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Switch to light mode' }));
    expect(store.getState().userSettings.theme).toBe('light');

    await user.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
    expect(store.getState().userSettings.theme).toBe('dark');
  });
});
