(() => {
  const notifyForm = document.getElementById('notify-form');
  const notifyEmail = document.getElementById('notify-email');
  const notifyFeedback = document.getElementById('notify-feedback');

  if (!notifyForm || !notifyEmail || !notifyFeedback) {
    return;
  }

  const submitBtn = notifyForm.querySelector('.notify-submit-btn');
  const submitLabel = submitBtn ? submitBtn.querySelector('span') : null;
  const honeypotField = notifyForm.querySelector('input[name="website"]');
  const defaultLabel = submitLabel ? submitLabel.textContent : 'Notify me';
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  function setSubmitting(isSubmitting) {
    if (!submitBtn) return;
    submitBtn.disabled = isSubmitting;
    if (submitLabel) {
      submitLabel.textContent = isSubmitting ? 'Saving…' : defaultLabel;
    }
  }

  notifyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const email = notifyEmail.value.trim();

    if (!emailPattern.test(email)) {
      notifyFeedback.classList.add('is-error');
      notifyFeedback.textContent = 'Please enter a valid email address.';
      notifyEmail.focus();
      return;
    }

    setSubmitting(true);
    notifyFeedback.classList.remove('is-error');
    notifyFeedback.textContent = '';

    try {
      const response = await fetch('/api/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          website: honeypotField ? honeypotField.value : '',
        }),
      });

      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }

      if (!response.ok || !data.ok) {
        notifyFeedback.classList.add('is-error');
        notifyFeedback.textContent =
          data.error || 'Unable to save right now. Please try again.';
        return;
      }

      notifyEmail.value = '';
      notifyFeedback.classList.remove('is-error');
      notifyFeedback.textContent =
        data.message || 'You’re on the list. We’ll notify you when Gloom launches.';
    } catch {
      notifyFeedback.classList.add('is-error');
      notifyFeedback.textContent = 'Unable to save right now. Please try again.';
    } finally {
      setSubmitting(false);
    }
  });
})();
